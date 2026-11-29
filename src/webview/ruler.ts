// Point-to-point ruler (Fusion-style "Measure"): click two points that snap to vertices,
// circle centres, edge midpoints, edges or faces. Shows distance, dX/dY/dZ and, when both
// picks allow it, face-to-face / point-to-plane distance and angles. Drawn as an HTML/SVG
// overlay on top of the three-cad-viewer canvas; it never changes the model.

import * as THREE from 'three';
import { fitEdge, EdgeFit, ShapeBinary } from '../core/convert';

type SnapKind = 'vertex' | 'center' | 'midpoint' | 'edge' | 'face';
const PRIORITY: Record<SnapKind, number> = { vertex: 0, center: 1, midpoint: 2, edge: 3, face: 4 };
const KIND_LABEL: Record<SnapKind, string> = { vertex: 'Vertex', center: 'Center', midpoint: 'Midpoint', edge: 'Edge', face: 'Face' };
const SNAP_PX = 10;

export interface Snap {
  kind: SnapKind;
  p: THREE.Vector3;
  part?: string;
  /** face: unit normal (world) and whether the face is planar */
  normal?: THREE.Vector3; planar?: boolean;
  /** straight edge: unit direction (world) */
  dir?: THREE.Vector3;
  /** circle centre or arc edge: radius */
  radius?: number;
}
export interface Measurement { a: Snap; b: Snap; dist: number; d: THREE.Vector3; extras: string[] }

interface PartData {
  id: string;
  shape: ShapeBinary;
  faceEnd: Uint32Array;     // cumulative triangle count per face
  edgeStart: Uint32Array;   // first segment index per edge
  fits: EdgeFit[] | null;   // lazily computed
  tol: number;
}

// Minimal view of three-cad-viewer internals used here
interface ViewerLike {
  ready: boolean;
  renderer: THREE.WebGLRenderer;
  camera: { getCamera(): THREE.PerspectiveCamera | THREE.OrthographicCamera };
  nestedGroup: { groups: Record<string, THREE.Object3D & { front?: THREE.Mesh | null }> } | null;
}

export class Ruler {
  active = false;
  measurements: Measurement[] = [];
  private parts = new Map<string, PartData>();
  private meshPart = new Map<THREE.Object3D, PartData>();
  private first: Snap | null = null;
  private hover: Snap | null = null;
  private mouse: { x: number; y: number } | null = null;
  private down: { x: number; y: number } | null = null;
  private raycaster = new THREE.Raycaster();
  private overlay: HTMLDivElement;
  private svg: SVGSVGElement;
  private labels: HTMLDivElement;
  private panel: HTMLDivElement;
  private canvas: HTMLCanvasElement | null = null;
  private frame = 0;
  private pending = false;

  constructor(private getViewer: () => ViewerLike | null, private onChange: (active: boolean) => void) {
    this.overlay = document.createElement('div');
    this.overlay.className = 'ruler-overlay';
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.labels = document.createElement('div');
    this.panel = document.createElement('div');
    this.panel.className = 'ruler-panel';
    this.overlay.append(this.svg, this.labels);
    document.body.append(this.overlay, this.panel);
    // capture phase: three-cad-viewer's own shortcut handler stops Escape before it bubbles to window
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !this.active) return;
      e.stopPropagation();
      if (this.first) { this.first = null; this.draw(); } else this.setActive(false);
    }, true);
    this.loop();
  }

  /** Call after each viewer.render(): re-index the scene for picking. */
  attach(shapes: unknown) {
    this.parts.clear();
    this.meshPart.clear();
    const walk = (p: { id: string; shape?: ShapeBinary; parts?: unknown[] }) => {
      if (p.shape) this.parts.set(p.id, makePart(p.id, p.shape));
      for (const c of (p.parts ?? []) as typeof p[]) walk(c);
    };
    walk(shapes as { id: string });
    const v = this.getViewer();
    const groups = v?.nestedGroup?.groups ?? {};
    const ids = [...this.parts.keys()].sort((a, b) => b.length - a.length);
    for (const [key, g] of Object.entries(groups)) {
      const id = this.parts.has(key) ? key : ids.find((i) => key.startsWith(i + '/') || key === i);
      if (!id || !g) continue;
      const part = this.parts.get(id)!;
      const front = (g as { front?: THREE.Mesh | null }).front;
      if (front) this.meshPart.set(front, part);
    }
    const canvas = v?.renderer?.domElement ?? null;
    if (canvas && canvas !== this.canvas) this.bindCanvas(canvas);
    this.first = null;
    this.draw();
  }

  setActive(on: boolean) {
    this.active = on;
    this.first = null;
    this.hover = null;
    if (this.canvas) this.canvas.style.cursor = on ? 'crosshair' : '';
    this.onChange(on);
    this.draw();
  }

  clear() { this.measurements = []; this.first = null; this.draw(); }

  // ---------- input ----------
  private bindCanvas(c: HTMLCanvasElement) {
    this.canvas = c;
    c.addEventListener('pointermove', (e) => {
      if (!this.active) return;
      this.mouse = { x: e.clientX, y: e.clientY };
      if (!this.pending) { this.pending = true; requestAnimationFrame(() => { this.pending = false; this.updateHover(); }); }
    });
    c.addEventListener('pointerleave', () => { this.mouse = null; this.hover = null; this.draw(); });
    c.addEventListener('pointerdown', (e) => { if (this.active && e.button === 0) this.down = { x: e.clientX, y: e.clientY }; });
    c.addEventListener('pointerup', (e) => {
      if (!this.active || e.button !== 0 || !this.down) return;
      const moved = Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y);
      this.down = null;
      if (moved > 5) return; // that was an orbit/pan drag
      this.mouse = { x: e.clientX, y: e.clientY };
      this.updateHover();
      if (this.hover) this.pick(this.hover);
    });
  }

  private pick(s: Snap) {
    if (!this.first) { this.first = s; this.draw(); return; }
    this.measurements.push(measure(this.first, s));
    this.first = null;
    this.draw();
  }

  /** Test hook: snap at a screen position and click there. */
  clickAt(x: number, y: number): Snap | null {
    this.mouse = { x, y };
    this.updateHover();
    if (this.hover) this.pick(this.hover);
    return this.hover;
  }

  // ---------- snapping ----------
  private updateHover() {
    this.hover = this.mouse ? this.snapAt(this.mouse.x, this.mouse.y) : null;
    this.draw();
  }

  snapAt(cx: number, cy: number): Snap | null {
    const v = this.getViewer();
    if (!v || !v.ready || !this.canvas) return null;
    const cam = v.camera.getCamera();
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((cx - rect.left) / rect.width) * 2 - 1, -((cy - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, cam);
    const ray = this.raycaster.ray;

    // visible face meshes
    const meshes: THREE.Mesh[] = [];
    for (const m of this.meshPart.keys()) if (isShown(m)) meshes.push(m as THREE.Mesh);
    const hits = this.raycaster.intersectObjects(meshes, false).filter((h) => !isClipped(h.point, h.object as THREE.Mesh, v.renderer));
    const hit = hits[0] ?? null;

    const pxAt = (p: THREE.Vector3) => worldPerPixel(cam, p, rect.height);
    const toScreen = (p: THREE.Vector3) => { const q = p.clone().project(cam); return { x: rect.left + ((q.x + 1) / 2) * rect.width, y: rect.top + ((1 - q.y) / 2) * rect.height }; };
    const occluded = (p: THREE.Vector3) => {
      if (!hit) return false;
      const t = p.clone().sub(ray.origin).dot(ray.direction);
      return t > hit.distance + pxAt(hit.point) * 4;
    };

    let best: { s: Snap; pr: number; d: number } | null = null;
    const offer = (s: Snap, screenDist: number) => {
      const pr = PRIORITY[s.kind];
      if (!best || pr < best.pr || (pr === best.pr && screenDist < best.d)) best = { s, pr, d: screenDist };
    };

    // 1. vertices and circle centres of visible parts (screen-space)
    for (const [mesh, part] of this.meshPart) {
      if (!isShown(mesh)) continue;
      const M = mesh.matrixWorld;
      const ov = part.shape.obj_vertices;
      for (let i = 0; i < ov.length; i += 3) {
        const p = new THREE.Vector3(ov[i], ov[i + 1], ov[i + 2]).applyMatrix4(M);
        const s = toScreen(p);
        const d = Math.hypot(s.x - cx, s.y - cy);
        if (d <= SNAP_PX && !occluded(p)) offer({ kind: 'vertex', p, part: part.id }, d);
      }
      for (const f of fits(part)) {
        if (f.type !== 1 || !f.center) continue;
        const p = new THREE.Vector3(...(f.center as [number, number, number])).applyMatrix4(M);
        const s = toScreen(p);
        const d = Math.hypot(s.x - cx, s.y - cy);
        if (d <= SNAP_PX && !occluded(p)) offer({ kind: 'center', p, part: part.id, radius: f.radius }, d);
      }
    }

    // 2. edges of the part under the cursor (3D distance to the hit point)
    if (hit) {
      const mesh = hit.object as THREE.Mesh;
      const part = this.meshPart.get(mesh)!;
      const M = mesh.matrixWorld;
      const inv = M.clone().invert();
      const local = hit.point.clone().applyMatrix4(inv);
      const tolW = pxAt(hit.point) * 8;
      const e = part.shape.edges, spe = part.shape.segments_per_edge;
      const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
      let bestE = -1, bestD = tolW, bestP = new THREE.Vector3();
      for (let ei = 0; ei < spe.length; ei++) {
        const s0 = part.edgeStart[ei], s1 = s0 + spe[ei];
        for (let s = s0; s < s1; s++) {
          a.set(e[s * 6], e[s * 6 + 1], e[s * 6 + 2]); b.set(e[s * 6 + 3], e[s * 6 + 4], e[s * 6 + 5]);
          closestOnSegment(local, a, b, c);
          const d = c.distanceTo(local);
          if (d < bestD) { bestD = d; bestE = ei; bestP = c.clone(); }
        }
      }
      if (bestE >= 0) {
        const f = fits(part)[bestE];
        const pw = bestP.applyMatrix4(M);
        const sp = toScreen(pw);
        const snap: Snap = { kind: 'edge', p: pw, part: part.id };
        if (f.type === 0 && f.ends) {
          const e0 = new THREE.Vector3(...(f.ends[0] as [number, number, number])).applyMatrix4(M);
          const e1 = new THREE.Vector3(...(f.ends[1] as [number, number, number])).applyMatrix4(M);
          snap.dir = e1.clone().sub(e0).normalize();
          const mid = e0.clone().add(e1).multiplyScalar(0.5);
          const ms = toScreen(mid);
          const md = Math.hypot(ms.x - cx, ms.y - cy);
          if (md <= SNAP_PX) offer({ kind: 'midpoint', p: mid, part: part.id, dir: snap.dir }, md);
        } else if (f.type === 1) snap.radius = f.radius;
        offer(snap, Math.hypot(sp.x - cx, sp.y - cy));
      }
      // 3. the face point itself
      const n = hit.face ? hit.face.normal.clone().transformDirection(M) : undefined;
      offer({ kind: 'face', p: hit.point.clone(), part: part.id, normal: n, planar: isPlanar(part, mesh, hit.faceIndex ?? -1) }, 0);
    }
    return best ? (best as { s: Snap }).s : null;
  }

  // ---------- drawing ----------
  private loop() {
    const tick = () => {
      // camera moves are not announced to us; redraw every frame while something is visible
      if (this.active || this.measurements.length) this.draw();
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  private draw() {
    const v = this.getViewer();
    const show = !!(v && v.ready && this.canvas && (this.active || this.measurements.length));
    this.overlay.style.display = show ? 'block' : 'none';
    this.panel.style.display = show && this.measurements.length + (this.active ? 1 : 0) > 0 ? 'block' : 'none';
    if (!show || !v || !this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    Object.assign(this.overlay.style, { left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px' });
    this.svg.setAttribute('width', String(rect.width));
    this.svg.setAttribute('height', String(rect.height));
    const cam = v.camera.getCamera();
    const S = (p: THREE.Vector3) => { const q = p.clone().project(cam); return { x: ((q.x + 1) / 2) * rect.width, y: ((1 - q.y) / 2) * rect.height }; };

    let svg = '';
    let labels = '';
    this.measurements.forEach((m, i) => {
      const a = S(m.a.p), b = S(m.b.p);
      svg += `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" class="rl-line"/>` + marker(a, m.a.kind, 'rl-end') + marker(b, m.b.kind, 'rl-end');
      labels += `<div class="rl-label" style="left:${(a.x + b.x) / 2}px;top:${(a.y + b.y) / 2}px"><b>${i + 1}</b> ${fmt(m.dist)} mm</div>`;
    });
    if (this.active && this.first) {
      const a = S(this.first.p);
      svg += marker(a, this.first.kind, 'rl-first');
      if (this.hover) {
        const b = S(this.hover.p);
        svg += `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" class="rl-rubber"/>`;
        labels += `<div class="rl-label live" style="left:${(a.x + b.x) / 2}px;top:${(a.y + b.y) / 2}px">${fmt(this.first.p.distanceTo(this.hover.p))} mm</div>`;
      }
    }
    if (this.active && this.hover) {
      const h = S(this.hover.p);
      svg += marker(h, this.hover.kind, 'rl-hover');
      const extra = this.hover.radius ? ` Ø${fmt(this.hover.radius * 2)}` : '';
      labels += `<div class="rl-tip" style="left:${h.x + 12}px;top:${h.y + 12}px">${KIND_LABEL[this.hover.kind]}${extra}</div>`;
    }
    this.svg.innerHTML = svg;
    this.labels.innerHTML = labels;
    this.renderPanel(rect);
  }

  private panelKey = '';
  /** collapsed: only the header is shown, so the panel does not cover the model */
  collapsed = false;
  private renderPanel(rect: DOMRect) {
    Object.assign(this.panel.style, { right: Math.max(8, window.innerWidth - rect.right + 8) + 'px', bottom: Math.max(8, window.innerHeight - rect.bottom + 8) + 'px' });
    const hint = this.active ? (this.first ? 'Pick the second point · Esc cancels' : 'Pick the first point (vertex, center, midpoint, edge or face)') : '';
    const n = this.measurements.length;
    const key = hint + '|' + n + '|' + this.collapsed;
    if (key === this.panelKey) return; // avoid rebuilding buttons every frame
    this.panelKey = key;
    const toggle = `<button data-act="toggle" title="${this.collapsed ? 'Show measurements' : 'Hide measurements'}">${this.collapsed ? '▸' : '▾'}</button>`;
    const head = `<div class="rl-head">Ruler${this.collapsed && n ? ` (${n})` : ''} ${toggle}${n ? `<button data-act="copy">Copy</button><button data-act="clear">Clear</button>` : ''}</div>`;
    const rows = this.measurements.map((m, i) => `<div class="rl-row"><div><b>${i + 1}.</b> <b>${fmt(m.dist)} mm</b> <span class="rl-kinds">${KIND_LABEL[m.a.kind]} → ${KIND_LABEL[m.b.kind]}</span>
      <button data-del="${i}" title="Remove">✕</button></div>
      <div class="rl-d">ΔX ${fmt(m.d.x)} · ΔY ${fmt(m.d.y)} · ΔZ ${fmt(m.d.z)}</div>${m.extras.map((x) => `<div class="rl-x">${x}</div>`).join('')}</div>`).join('');
    this.panel.innerHTML = head + (this.collapsed ? '' : `${rows}${hint ? `<div class="rl-hint">${hint}</div>` : ''}`);
    this.panel.querySelectorAll('button').forEach((btn) => btn.addEventListener('click', () => {
      const del = btn.getAttribute('data-del'), act = btn.getAttribute('data-act');
      if (del !== null) { this.measurements.splice(+del, 1); this.panelKey = ''; this.draw(); }
      else if (act === 'toggle') { this.collapsed = !this.collapsed; this.panelKey = ''; this.draw(); }
      else if (act === 'clear') { this.clear(); this.panelKey = ''; }
      else if (act === 'copy') copyText(this.asText());
    }));
  }

  asText(): string {
    return this.measurements.map((m, i) => [`${i + 1}. ${fmt(m.dist)} mm (${KIND_LABEL[m.a.kind]} -> ${KIND_LABEL[m.b.kind]})`,
      `   dX ${fmt(m.d.x)}  dY ${fmt(m.d.y)}  dZ ${fmt(m.d.z)}`,
      `   A (${fmt(m.a.p.x)}, ${fmt(m.a.p.y)}, ${fmt(m.a.p.z)})  B (${fmt(m.b.p.x)}, ${fmt(m.b.p.y)}, ${fmt(m.b.p.z)})`,
      ...m.extras.map((x) => '   ' + x.replace(/<[^>]+>/g, ''))].join('\n')).join('\n');
  }
}

// ---------- geometry helpers ----------

function makePart(id: string, shape: ShapeBinary): PartData {
  const tpf = shape.triangles_per_face, spe = shape.segments_per_edge;
  const faceEnd = new Uint32Array(tpf.length);
  let acc = 0;
  for (let i = 0; i < tpf.length; i++) { acc += tpf[i]; faceEnd[i] = acc; }
  const edgeStart = new Uint32Array(spe.length);
  acc = 0;
  for (let i = 0; i < spe.length; i++) { edgeStart[i] = acc; acc += spe[i]; }
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < shape.vertices.length; i++) { const x = shape.vertices[i]; if (x < lo) lo = x; if (x > hi) hi = x; }
  return { id, shape, faceEnd, edgeStart, fits: null, tol: Math.max(1e-9, (hi - lo) * 1e-5) };
}

function fits(part: PartData): EdgeFit[] {
  if (part.fits) return part.fits;
  const e = part.shape.edges, spe = part.shape.segments_per_edge;
  part.fits = Array.from(spe, (n, ei) => {
    const s0 = part.edgeStart[ei];
    const pts: number[] = [];
    const seen = new Set<string>();
    for (let s = s0; s < s0 + n; s++) for (const o of [0, 3]) {
      const k = s * 6 + o;
      const key = `${e[k].toFixed(6)},${e[k + 1].toFixed(6)},${e[k + 2].toFixed(6)}`;
      if (!seen.has(key)) { seen.add(key); pts.push(e[k], e[k + 1], e[k + 2]); }
    }
    return fitEdge(pts, part.tol);
  });
  return part.fits;
}

function isPlanar(part: PartData, mesh: THREE.Mesh, triIndex: number): boolean | undefined {
  const idx = mesh.geometry.index;
  if (triIndex < 0 || !idx || idx.count !== part.shape.triangles.length) return undefined; // geometry order unknown
  let lo = 0, hi = part.faceEnd.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (part.faceEnd[mid] > triIndex) hi = mid; else lo = mid + 1; }
  return part.shape.face_types[lo] === 0;
}

function isShown(o: THREE.Object3D): boolean {
  for (let x: THREE.Object3D | null = o; x; x = x.parent) if (!x.visible) return false;
  const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
  if (Array.isArray(mat)) return mat.some((m) => m.visible);
  return !mat || mat.visible;
}

function isClipped(p: THREE.Vector3, mesh: THREE.Mesh, renderer: THREE.WebGLRenderer): boolean {
  const mat = mesh.material as THREE.Material;
  const planes = [...(renderer.clippingPlanes ?? []), ...((mat && mat.clippingPlanes) ?? [])];
  if (!planes.length) return false;
  const intersect = !!(mat && mat.clipIntersection);
  const outside = planes.map((pl) => pl.distanceToPoint(p) < 0);
  return intersect ? outside.every(Boolean) : outside.some(Boolean);
}

function worldPerPixel(cam: THREE.PerspectiveCamera | THREE.OrthographicCamera, p: THREE.Vector3, h: number): number {
  if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
    const c = cam as THREE.OrthographicCamera;
    return (c.top - c.bottom) / c.zoom / h;
  }
  const c = cam as THREE.PerspectiveCamera;
  return (2 * Math.tan((c.fov * Math.PI) / 360) * p.distanceTo(c.position)) / h;
}

function closestOnSegment(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, out: THREE.Vector3) {
  const ab = b.clone().sub(a);
  const l2 = ab.lengthSq();
  const t = l2 > 0 ? Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / l2)) : 0;
  return out.copy(a).addScaledVector(ab, t);
}

export function measure(a: Snap, b: Snap): Measurement {
  const d = b.p.clone().sub(a.p);
  const extras: string[] = [];
  const deg = (r: number) => `${((r * 180) / Math.PI).toFixed(2)}°`;
  if (a.kind === 'face' && b.kind === 'face' && a.normal && b.normal && a.planar && b.planar) {
    const dot = Math.abs(a.normal.dot(b.normal));
    if (dot > 0.99985) extras.push(`Parallel faces: <b>${fmt(Math.abs(a.normal.dot(d)))} mm</b> apart`);
    else extras.push(`Angle between faces: <b>${deg(Math.acos(Math.min(1, dot)))}</b>`);
  } else if (a.dir && b.dir) {
    const dot = Math.abs(a.dir.dot(b.dir));
    if (dot > 0.99985) extras.push(`Parallel edges: <b>${fmt(d.clone().cross(a.dir).length())} mm</b> apart`);
    else extras.push(`Angle between edges: <b>${deg(Math.acos(Math.min(1, dot)))}</b>`);
  } else {
    const plane = a.kind === 'face' && a.planar && a.normal ? a : b.kind === 'face' && b.planar && b.normal ? b : null;
    const other = plane === a ? b : a;
    if (plane && other.kind !== 'face') extras.push(`${KIND_LABEL[other.kind]} to face plane: <b>${fmt(Math.abs(plane.normal!.dot(other.p.clone().sub(plane.p))))} mm</b>`);
  }
  for (const s of [a, b]) if (s.radius && s.kind === 'center') extras.push(`Circle Ø <b>${fmt(s.radius * 2)} mm</b> (R ${fmt(s.radius)})`);
  return { a, b, dist: d.length(), d, extras };
}

function marker(p: { x: number; y: number }, kind: SnapKind, cls: string): string {
  const { x, y } = p;
  switch (kind) {
    case 'vertex': return `<rect x="${x - 4}" y="${y - 4}" width="8" height="8" class="${cls}"/>`;
    case 'center': return `<circle cx="${x}" cy="${y}" r="6" class="${cls} hollow"/><path d="M${x - 8} ${y}H${x + 8}M${x} ${y - 8}V${y + 8}" class="${cls} stroke"/>`;
    case 'midpoint': return `<path d="M${x} ${y - 6}L${x + 6} ${y + 5}H${x - 6}Z" class="${cls}"/>`;
    case 'edge': return `<circle cx="${x}" cy="${y}" r="4" class="${cls}"/>`;
    default: return `<circle cx="${x}" cy="${y}" r="5" class="${cls} hollow"/><circle cx="${x}" cy="${y}" r="1.5" class="${cls}"/>`;
  }
}

export function fmt(v: number): string {
  const a = Math.abs(v);
  return (a >= 1000 ? v.toFixed(1) : a >= 1 ? v.toFixed(3) : v.toFixed(4)).replace(/^-0(\.0+)?$/, '0$1');
}

function copyText(text: string) {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.append(ta); ta.select();
    try { document.execCommand('copy'); } finally { ta.remove(); }
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(fallback); else fallback();
}
