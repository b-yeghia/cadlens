// Convert triangle meshes (from occt-import-js or STL) into three-cad-viewer "Shapes".
//
// three-cad-viewer wants, per part: triangles grouped by CAD face (triangles_per_face),
// CAD edges as line segments (segments_per_edge), CAD vertices, and OCCT type codes for
// faces (GeomAbs_SurfaceType) and edges (GeomAbs_CurveType). occt-import-js gives face
// ranges but no edges, and STL gives neither, so both are derived here from the mesh:
//  - edges  = boundaries between different faces (plus open boundaries),
//  - faces  = B-rep faces (STEP) or smooth regions grown across small angles (STL),
//  - types  = plane / cylinder / other, line / circle / other, by geometric tests.

import { PairMap, weldPositions } from './pairmap';

export interface ShapeBinary {
  vertices: Float32Array;
  normals: Float32Array;
  triangles: Uint32Array;
  edges: Float32Array;
  obj_vertices: Float32Array;
  edge_types: Uint8Array;
  face_types: Uint32Array;
  triangles_per_face: Uint32Array;
  segments_per_edge: Uint32Array;
}

export interface Part {
  version: number;
  id: string;
  name: string;
  type?: string;
  subtype?: string;
  shape?: ShapeBinary;
  state?: [number, number];
  color?: string;
  alpha?: number;
  renderback?: boolean;
  loc: [[number, number, number], [number, number, number, number]];
  parts?: Part[];
  bb?: { xmin: number; xmax: number; ymin: number; ymax: number; zmin: number; zmax: number } | null;
  normal_len?: number;
}

export interface MeshStats { triangles: number; faces: number; edges: number; vertices: number }

// GeomAbs_SurfaceType / GeomAbs_CurveType codes used by three-cad-viewer
const FACE_PLANE = 0, FACE_CYLINDER = 1, FACE_OTHER = 10;
const EDGE_LINE = 0, EDGE_CIRCLE = 1, EDGE_BSPLINE = 6;

const IDENT_LOC: Part['loc'] = [[0, 0, 0], [0, 0, 0, 1]];

/**
 * Build one three-cad-viewer shape from a triangle mesh.
 * @param pos     vertex positions (xyz)
 * @param nrm     vertex normals, or null to compute smooth normals per face
 * @param index   triangle indices, or null for a non-indexed mesh
 * @param faceRanges inclusive triangle ranges per B-rep face, or null to grow faces (STL)
 * @param creaseDeg  angle between neighbouring triangles that starts a new face (STL only)
 */
export function meshToShape(
  pos: ArrayLike<number>,
  nrm: ArrayLike<number> | null,
  index: ArrayLike<number> | null,
  faceRanges: { first: number; last: number }[] | null,
  creaseDeg = 30,
): { shape: ShapeBinary; stats: MeshStats } {
  const nVert = pos.length / 3;
  const idx: ArrayLike<number> = index ?? identityIndex(nVert);
  const nTri = Math.floor(idx.length / 3);

  // bounding box diagonal -> welding tolerance
  const bb = bbox(pos);
  const diag = Math.hypot(bb.xmax - bb.xmin, bb.ymax - bb.ymin, bb.zmax - bb.zmin) || 1;
  const tol = diag * 2e-7;
  const weld = weldPositions(pos, tol);
  const W = weld.ids;

  // triangle normals (unit) and areas
  const tn = new Float32Array(nTri * 3);
  for (let t = 0; t < nTri; t++) {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    tn[t * 3] = nx / l; tn[t * 3 + 1] = ny / l; tn[t * 3 + 2] = nz / l;
  }

  // ---- face id per triangle ----
  const faceOf = new Int32Array(nTri).fill(-1);
  let nFaces = 0;
  if (faceRanges && faceRanges.length) {
    faceRanges.forEach((r, f) => { for (let t = Math.max(0, r.first); t <= Math.min(nTri - 1, r.last); t++) faceOf[t] = f; });
    nFaces = faceRanges.length;
    for (let t = 0; t < nTri; t++) if (faceOf[t] < 0) faceOf[t] = nFaces++; // uncovered triangles
  } else {
    nFaces = growFaces(idx, nTri, W, weld.count, tn, Math.cos((creaseDeg * Math.PI) / 180), faceOf);
  }

  // triangles of each face (counting sort)
  const faceStart = new Int32Array(nFaces + 1);
  for (let t = 0; t < nTri; t++) faceStart[faceOf[t] + 1]++;
  for (let f = 0; f < nFaces; f++) faceStart[f + 1] += faceStart[f];
  const order = new Int32Array(nTri);
  {
    const fill = faceStart.slice(0, nFaces);
    for (let t = 0; t < nTri; t++) order[fill[faceOf[t]]++] = t;
  }

  // ---- boundary segments between faces (keyed by weld ids) ----
  const edgeMap = new PairMap(nTri * 3);
  const segA: number[] = [], segB: number[] = [], segF1: number[] = [], segF2: number[] = [], segCount: number[] = [];
  const segV: number[] = []; // original vertex index of endpoint A and B (for positions)
  for (let t = 0; t < nTri; t++) {
    const f = faceOf[t];
    for (let k = 0; k < 3; k++) {
      const va = idx[t * 3 + k], vb = idx[t * 3 + ((k + 1) % 3)];
      let a = W[va], b = W[vb];
      if (a === b) continue; // degenerate
      let oa = va, ob = vb;
      if (a > b) { const s = a; a = b; b = s; oa = vb; ob = va; }
      const s = edgeMap.getOrSet(a, b, segA.length);
      if (s === -1) {
        segA.push(a); segB.push(b); segF1.push(f); segF2.push(-1); segCount.push(1); segV.push(oa, ob);
      } else {
        segCount[s]++;
        if (f !== segF1[s] && segF2[s] === -1) segF2[s] = f;
      }
    }
  }

  // feature segments grouped by face pair
  const groups = new Map<number, number[]>();
  for (let s = 0; s < segA.length; s++) {
    const f1 = segF1[s], f2 = segF2[s];
    // open boundary, border between two faces, or non-manifold; seams inside one face are skipped
    const feature = segCount[s] === 1 || f2 !== -1 || segCount[s] > 2;
    if (!feature) continue;
    const lo = Math.min(f1, f2), hi = Math.max(f1, f2); // lo may be -1 for open boundary
    const key = (lo + 1) * (nFaces + 1) + (hi + 1);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push(s);
  }

  // split each group into connected chains -> CAD edges
  const edgeSegs: number[][] = [];
  const vertexDeg = new Map<number, number>(); // weld id -> chain-end count, for CAD vertices
  for (const g of groups.values()) {
    const adj = new Map<number, number[]>();
    for (const s of g) {
      for (const w of [segA[s], segB[s]]) { let l = adj.get(w); if (!l) adj.set(w, (l = [])); l.push(s); }
    }
    const seen = new Set<number>();
    for (const s0 of g) {
      if (seen.has(s0)) continue;
      const chain: number[] = [];
      const stack = [s0];
      seen.add(s0);
      while (stack.length) {
        const s = stack.pop()!;
        chain.push(s);
        for (const w of [segA[s], segB[s]]) for (const n of adj.get(w)!) if (!seen.has(n)) { seen.add(n); stack.push(n); }
      }
      edgeSegs.push(chain);
      // chain ends (degree 1 inside the chain) are CAD vertices
      const deg = new Map<number, number>();
      for (const s of chain) for (const w of [segA[s], segB[s]]) deg.set(w, (deg.get(w) ?? 0) + 1);
      for (const [w, d] of deg) if (d === 1) vertexDeg.set(w, s0);
    }
  }

  // ---- output: per-face vertices, normals, triangles ----
  // upper bound of output vertices: one per triangle corner
  const outPos = new Float32Array(nTri * 9), outNrm = new Float32Array(nTri * 9);
  let nv = 0;
  const triangles = new Uint32Array(nTri * 3);
  const trianglesPerFace = new Uint32Array(nFaces);
  const faceTypes = new Uint32Array(nFaces);
  const stamp = new Int32Array(Math.max(1, nVert)).fill(-1);
  const stampFace = new Int32Array(stamp.length).fill(-1);
  let ti = 0;
  for (let f = 0; f < nFaces; f++) {
    const t0 = faceStart[f], t1 = faceStart[f + 1];
    trianglesPerFace[f] = t1 - t0;
    const base = nv;
    // map vertex -> new index; with given normals keep original vertices, else merge by weld id
    for (let i = t0; i < t1; i++) {
      const t = order[i];
      for (let k = 0; k < 3; k++) {
        const v = idx[t * 3 + k];
        const key = nrm ? v : W[v];
        if (stampFace[key] !== f) {
          stampFace[key] = f;
          stamp[key] = nv;
          outPos[nv * 3] = pos[v * 3]; outPos[nv * 3 + 1] = pos[v * 3 + 1]; outPos[nv * 3 + 2] = pos[v * 3 + 2];
          if (nrm) { outNrm[nv * 3] = nrm[v * 3]; outNrm[nv * 3 + 1] = nrm[v * 3 + 1]; outNrm[nv * 3 + 2] = nrm[v * 3 + 2]; }
          nv++;
        }
        const ni = stamp[key];
        triangles[ti++] = ni;
        if (!nrm) { outNrm[ni * 3] += tn[t * 3]; outNrm[ni * 3 + 1] += tn[t * 3 + 1]; outNrm[ni * 3 + 2] += tn[t * 3 + 2]; }
      }
    }
    if (!nrm) for (let ni = base; ni < nv; ni++) {
      const l = Math.hypot(outNrm[ni * 3], outNrm[ni * 3 + 1], outNrm[ni * 3 + 2]) || 1;
      outNrm[ni * 3] /= l; outNrm[ni * 3 + 1] /= l; outNrm[ni * 3 + 2] /= l;
    }
    faceTypes[f] = classifyFace(outPos, outNrm, base, nv, diag);
  }

  // edges
  let nSeg = 0;
  for (const c of edgeSegs) nSeg += c.length;
  const edges = new Float32Array(nSeg * 6);
  const segmentsPerEdge = new Uint32Array(edgeSegs.length);
  const edgeTypes = new Uint8Array(edgeSegs.length);
  let ei = 0;
  edgeSegs.forEach((chain, e) => {
    segmentsPerEdge[e] = chain.length;
    const pts: number[] = [];
    const used = new Set<number>();
    for (const s of chain) {
      const va = segV[s * 2], vb = segV[s * 2 + 1];
      edges[ei++] = pos[va * 3]; edges[ei++] = pos[va * 3 + 1]; edges[ei++] = pos[va * 3 + 2];
      edges[ei++] = pos[vb * 3]; edges[ei++] = pos[vb * 3 + 1]; edges[ei++] = pos[vb * 3 + 2];
      for (const v of [va, vb]) if (!used.has(W[v])) { used.add(W[v]); pts.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]); }
    }
    edgeTypes[e] = classifyEdge(pts, diag);
  });

  // CAD vertices: chain ends, positions from the weld id's first vertex
  const firstVertOfWeld = new Int32Array(weld.count).fill(-1);
  for (let v = 0; v < nVert; v++) if (firstVertOfWeld[W[v]] < 0) firstVertOfWeld[W[v]] = v;
  const objV = new Float32Array(vertexDeg.size * 3);
  let oi = 0;
  for (const w of vertexDeg.keys()) {
    const v = firstVertOfWeld[w];
    objV[oi++] = pos[v * 3]; objV[oi++] = pos[v * 3 + 1]; objV[oi++] = pos[v * 3 + 2];
  }

  const shape: ShapeBinary = {
    vertices: outPos.slice(0, nv * 3),
    normals: outNrm.slice(0, nv * 3),
    triangles,
    edges,
    obj_vertices: objV,
    edge_types: edgeTypes,
    face_types: faceTypes,
    triangles_per_face: trianglesPerFace,
    segments_per_edge: segmentsPerEdge,
  };
  return { shape, stats: { triangles: nTri, faces: nFaces, edges: edgeSegs.length, vertices: vertexDeg.size } };
}

/** STL: group triangles into smooth regions (union-find across edges below the crease angle). */
function growFaces(idx: ArrayLike<number>, nTri: number, W: Int32Array, nWeld: number, tn: Float32Array, cosCrease: number, faceOf: Int32Array): number {
  const parent = new Int32Array(nTri);
  for (let t = 0; t < nTri; t++) parent[t] = t;
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const map = new PairMap(nTri * 3);
  const firstTri: number[] = [];
  const hits: number[] = [];
  for (let t = 0; t < nTri; t++) {
    for (let k = 0; k < 3; k++) {
      let a = W[idx[t * 3 + k]], b = W[idx[t * 3 + ((k + 1) % 3)]];
      if (a === b) continue;
      if (a > b) { const s = a; a = b; b = s; }
      const s = map.getOrSet(a, b, firstTri.length);
      if (s === -1) { firstTri.push(t); hits.push(1); continue; }
      hits[s]++;
      if (hits[s] !== 2) continue; // non-manifold: do not merge
      const u = firstTri[s];
      const dot = tn[u * 3] * tn[t * 3] + tn[u * 3 + 1] * tn[t * 3 + 1] + tn[u * 3 + 2] * tn[t * 3 + 2];
      if (dot >= cosCrease) { const ru = find(u), rt = find(t); if (ru !== rt) parent[rt] = ru; }
    }
  }
  void nWeld;
  const id = new Int32Array(nTri).fill(-1);
  let n = 0;
  for (let t = 0; t < nTri; t++) { const r = find(t); if (id[r] < 0) id[r] = n++; faceOf[t] = id[r]; }
  return n;
}

function classifyFace(p: Float32Array, nrm: Float32Array, v0: number, v1: number, diag: number): number {
  if (v1 - v0 < 3) return FACE_OTHER;
  const nx = nrm[v0 * 3], ny = nrm[v0 * 3 + 1], nz = nrm[v0 * 3 + 2];
  let planar = true;
  for (let v = v0 + 1; v < v1 && planar; v++) {
    if (nx * nrm[v * 3] + ny * nrm[v * 3 + 1] + nz * nrm[v * 3 + 2] < 0.9999) planar = false;
  }
  if (planar) {
    const d0 = nx * p[v0 * 3] + ny * p[v0 * 3 + 1] + nz * p[v0 * 3 + 2];
    for (let v = v0 + 1; v < v1; v++) if (Math.abs(nx * p[v * 3] + ny * p[v * 3 + 1] + nz * p[v * 3 + 2] - d0) > diag * 1e-5) return FACE_OTHER;
    return FACE_PLANE;
  }
  // cylinder test: all normals perpendicular to one axis (axis = cross of the two most different normals)
  let best = 1, bi = v0;
  for (let v = v0 + 1; v < v1; v++) {
    const d = nx * nrm[v * 3] + ny * nrm[v * 3 + 1] + nz * nrm[v * 3 + 2];
    if (d < best) { best = d; bi = v; }
  }
  let ax = ny * nrm[bi * 3 + 2] - nz * nrm[bi * 3 + 1], ay = nz * nrm[bi * 3] - nx * nrm[bi * 3 + 2], az = nx * nrm[bi * 3 + 1] - ny * nrm[bi * 3];
  const al = Math.hypot(ax, ay, az);
  if (al < 1e-3) return FACE_OTHER;
  ax /= al; ay /= al; az /= al;
  for (let v = v0; v < v1; v++) if (Math.abs(ax * nrm[v * 3] + ay * nrm[v * 3 + 1] + az * nrm[v * 3 + 2]) > 0.02) return FACE_OTHER;
  return FACE_CYLINDER;
}

function classifyEdge(pts: number[], diag: number): number {
  return fitEdge(pts, diag * 1e-5).type;
}

export interface EdgeFit {
  type: number; // EDGE_LINE (0), EDGE_CIRCLE (1) or EDGE_BSPLINE (6)
  /** line: the two extreme points; circle: unused */
  ends?: [number[], number[]];
  /** circle or arc: centre, radius and unit axis */
  center?: number[]; radius?: number; axis?: number[];
}

/** Classify a polyline (flat xyz points) as straight line, circle/arc or other curve. */
export function fitEdge(pts: ArrayLike<number>, tol: number): EdgeFit {
  const n = pts.length / 3;
  const P = (i: number) => [pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]];
  if (n < 2) return { type: EDGE_BSPLINE };
  const p0 = P(0);
  // farthest from p0
  let i1 = 0, dmax = -1;
  for (let i = 1; i < n; i++) { const q = P(i); const d = (q[0] - p0[0]) ** 2 + (q[1] - p0[1]) ** 2 + (q[2] - p0[2]) ** 2; if (d > dmax) { dmax = d; i1 = i; } }
  const p1 = P(i1);
  const u = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const ul = Math.hypot(u[0], u[1], u[2]) || 1;
  // farthest from the line p0-p1
  let i2 = 0, lmax = -1;
  for (let i = 0; i < n; i++) {
    const q = P(i); const w = [q[0] - p0[0], q[1] - p0[1], q[2] - p0[2]];
    const c = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const d = Math.hypot(c[0], c[1], c[2]) / ul;
    if (d > lmax) { lmax = d; i2 = i; }
  }
  if (lmax <= tol) {
    // straight: extreme points along the direction
    let lo = Infinity, hi = -Infinity, ilo = 0, ihi = 0;
    for (let i = 0; i < n; i++) { const q = P(i); const t = ((q[0] - p0[0]) * u[0] + (q[1] - p0[1]) * u[1] + (q[2] - p0[2]) * u[2]) / ul; if (t < lo) { lo = t; ilo = i; } if (t > hi) { hi = t; ihi = i; } }
    return { type: EDGE_LINE, ends: [P(ilo), P(ihi)] };
  }
  // circle through p0, p1, p2
  const p2 = P(i2);
  const a = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]], b = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
  const axb = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const den = 2 * (axb[0] ** 2 + axb[1] ** 2 + axb[2] ** 2);
  if (den < 1e-30) return { type: EDGE_BSPLINE };
  const a2 = a[0] ** 2 + a[1] ** 2 + a[2] ** 2, b2 = b[0] ** 2 + b[1] ** 2 + b[2] ** 2;
  // center = p0 + ((|a|^2 b - |b|^2 a) x (a x b)) / (2 |a x b|^2)
  const t = [a2 * b[0] - b2 * a[0], a2 * b[1] - b2 * a[1], a2 * b[2] - b2 * a[2]];
  const cx = p0[0] + (t[1] * axb[2] - t[2] * axb[1]) / den;
  const cy = p0[1] + (t[2] * axb[0] - t[0] * axb[2]) / den;
  const cz = p0[2] + (t[0] * axb[1] - t[1] * axb[0]) / den;
  const r = Math.hypot(p0[0] - cx, p0[1] - cy, p0[2] - cz);
  const nl = Math.sqrt(den / 2);
  const nn = [axb[0] / nl, axb[1] / nl, axb[2] / nl];
  for (let i = 0; i < n; i++) {
    const q = P(i);
    const dr = Math.abs(Math.hypot(q[0] - cx, q[1] - cy, q[2] - cz) - r);
    const dp = Math.abs((q[0] - cx) * nn[0] + (q[1] - cy) * nn[1] + (q[2] - cz) * nn[2]);
    if (dr > Math.max(tol, r * 0.005) || dp > Math.max(tol, r * 0.005)) return { type: EDGE_BSPLINE };
  }
  return { type: EDGE_CIRCLE, center: [cx, cy, cz], radius: r, axis: nn };
}

function identityIndex(n: number): Uint32Array {
  const a = new Uint32Array(n);
  for (let i = 0; i < n; i++) a[i] = i;
  return a;
}

export function bbox(pos: ArrayLike<number>) {
  const b = { xmin: Infinity, xmax: -Infinity, ymin: Infinity, ymax: -Infinity, zmin: Infinity, zmax: -Infinity };
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    if (x < b.xmin) b.xmin = x; if (x > b.xmax) b.xmax = x;
    if (y < b.ymin) b.ymin = y; if (y > b.ymax) b.ymax = y;
    if (z < b.zmin) b.zmin = z; if (z > b.zmax) b.zmax = z;
  }
  if (!isFinite(b.xmin)) return { xmin: 0, xmax: 0, ymin: 0, ymax: 0, zmin: 0, zmax: 0 };
  return b;
}

function mergeBB(a: Part['bb'], b: Part['bb']): Part['bb'] {
  if (!a) return b; if (!b) return a;
  return { xmin: Math.min(a.xmin, b.xmin), xmax: Math.max(a.xmax, b.xmax), ymin: Math.min(a.ymin, b.ymin), ymax: Math.max(a.ymax, b.ymax), zmin: Math.min(a.zmin, b.zmin), zmax: Math.max(a.zmax, b.zmax) };
}

const DEFAULT_COLOR = '#c4cdd6';

function rgbToCss(c: number[] | undefined | null): string | null {
  if (!c || c.length < 3) return null;
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v <= 1 ? v * 255 : v))).toString(16).padStart(2, '0');
  return '#' + h(c[0]) + h(c[1]) + h(c[2]);
}

function safeName(s: string | undefined, fallback: string): string {
  const n = (s ?? '').replace(/[/\\]/g, '_').trim();
  return n || fallback;
}

function uniq(name: string, used: Set<string>): string {
  let n = name, i = 2;
  while (used.has(n)) n = `${name} (${i++})`;
  used.add(n);
  return n;
}

// ---- occt-import-js result -> Shapes tree ----

export interface OcctMesh {
  name?: string;
  color?: number[];
  brep_faces?: { first: number; last: number; color?: number[] | null }[];
  attributes: { position: { array: ArrayLike<number> }; normal?: { array: ArrayLike<number> } };
  index?: { array: ArrayLike<number> };
}
export interface OcctNode { name?: string; meshes?: number[]; children?: OcctNode[] }
export interface OcctResult { success: boolean; root: OcctNode; meshes: OcctMesh[] }

export function occtToShapes(res: OcctResult, rootName: string): { shapes: Part; stats: MeshStats & { parts: number } } {
  const stats = { triangles: 0, faces: 0, edges: 0, vertices: 0, parts: 0 };
  const built = new Map<number, { shape: ShapeBinary; bb: Part['bb'] }>();
  const meshShape = (mi: number) => {
    let b = built.get(mi);
    if (!b) {
      const m = res.meshes[mi];
      const pos = m.attributes.position.array;
      const r = meshToShape(pos, m.attributes.normal?.array ?? null, m.index?.array ?? null, m.brep_faces ?? null);
      stats.triangles += r.stats.triangles; stats.faces += r.stats.faces; stats.edges += r.stats.edges; stats.vertices += r.stats.vertices;
      b = { shape: r.shape, bb: bbox(pos) };
      built.set(mi, b);
    }
    return b;
  };

  const walk = (node: OcctNode, path: string, name: string): Part => {
    const group: Part = { version: 3, id: path, name, loc: IDENT_LOC, parts: [] };
    const used = new Set<string>();
    for (const mi of node.meshes ?? []) {
      const m = res.meshes[mi];
      const { shape, bb } = meshShape(mi);
      const pname = uniq(safeName(m.name, `Part ${mi + 1}`), used);
      const faceColor = m.brep_faces?.find((f) => f.color)?.color;
      group.parts!.push({
        version: 3, id: `${path}/${pname}`, name: pname, type: 'shapes', subtype: 'solid', shape,
        state: [1, 1], color: rgbToCss(m.color) ?? rgbToCss(faceColor) ?? DEFAULT_COLOR, alpha: 1, renderback: false,
        loc: IDENT_LOC, bb,
      });
      group.bb = mergeBB(group.bb ?? null, bb);
      stats.parts++;
    }
    for (const ch of node.children ?? []) {
      const cname = uniq(safeName(ch.name, 'Group'), used);
      const sub = walk(ch, `${path}/${cname}`, cname);
      if (sub.parts && sub.parts.length) { group.parts!.push(sub); group.bb = mergeBB(group.bb ?? null, sub.bb ?? null); }
    }
    return group;
  };

  const rname = safeName(rootName, 'Model');
  const shapes = walk(res.root, `/${rname}`, rname);
  // a lone child group adds nothing: lift it
  if (shapes.parts && shapes.parts.length === 1 && shapes.parts[0].parts) {
    const only = shapes.parts[0];
    shapes.parts = only.parts;
    relabel(shapes, `/${rname}`);
  }
  shapes.normal_len = 0;
  return { shapes, stats };
}

function relabel(p: Part, path: string) {
  p.id = path;
  for (const c of p.parts ?? []) relabel(c, `${path}/${c.name}`);
}

export function stlToShapes(positions: Float32Array, name: string): { shapes: Part; stats: MeshStats & { parts: number } } {
  const r = meshToShape(positions, null, null, null);
  const bb = bbox(positions);
  const n = safeName(name, 'Mesh');
  const shapes: Part = {
    version: 3, id: '/Model', name: 'Model', loc: IDENT_LOC, bb, normal_len: 0,
    parts: [{ version: 3, id: `/Model/${n}`, name: n, type: 'shapes', subtype: 'solid', shape: r.shape, state: [1, 1], color: DEFAULT_COLOR, alpha: 1, renderback: true, loc: IDENT_LOC, bb }],
  };
  return { shapes, stats: { ...r.stats, parts: 1 } };
}

/** Typed-array buffers inside a Shapes tree, for zero-copy postMessage. */
export function collectBuffers(p: Part, out: ArrayBuffer[] = []): ArrayBuffer[] {
  if (p.shape) for (const v of Object.values(p.shape)) if (ArrayBuffer.isView(v)) out.push(v.buffer as ArrayBuffer);
  for (const c of p.parts ?? []) collectBuffers(c, out);
  return out;
}
