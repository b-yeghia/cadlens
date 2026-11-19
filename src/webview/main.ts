// CadLens webview: hosts three-cad-viewer, loads models through the background worker,
// keeps the camera on reload. Talks to its host (VS Code extension now, Electron later)
// only through postMessage, so the same bundle serves both.

import { Display, Viewer } from 'three-cad-viewer';
import { Ruler } from './ruler';

type Theme = 'light' | 'dark';
interface Config { occtJs: string; occtWasm: string; worker: string; theme: Theme; host: 'vscode' | 'browser' }
// `data` can arrive in several shapes depending on the host and how it serialises messages:
// ArrayBuffer (preferred), a typed array, a Node Buffer as JSON ({type:'Buffer', data:[…]}),
// a plain number array, or an index-keyed object. toBytes() accepts all of them.
interface LoadMsg { type: 'load'; name: string; ext: string; data: unknown; quality: string; keepCamera: boolean; textViewAvailable: boolean }

function toBytes(d: unknown): Uint8Array {
  if (d instanceof ArrayBuffer) return new Uint8Array(d);
  if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  if (Array.isArray(d)) return Uint8Array.from(d as number[]);
  if (d && typeof d === 'object') {
    const o = d as { type?: string; data?: unknown; length?: number };
    if (o.type === 'Buffer' && Array.isArray(o.data)) return Uint8Array.from(o.data as number[]);
    const keys = Object.keys(o);
    if (keys.length && keys.every((k) => /^\d+$/.test(k))) {
      const out = new Uint8Array(keys.length);
      for (let i = 0; i < keys.length; i++) out[i] = (o as Record<string, number>)[i];
      return out;
    }
  }
  throw new Error(`File data arrived in an unknown format (${Object.prototype.toString.call(d)})`);
}
type HostMsg = LoadMsg | { type: 'theme'; theme: Theme } | { type: 'reloadRequest' } | { type: 'status'; text: string };

interface HostApi { post(msg: unknown): void }
declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };

const cfg: Config = JSON.parse(document.getElementById('cadlens-config')!.textContent!);
const host: HostApi = cfg.host === 'vscode'
  ? (() => { const api = acquireVsCodeApi(); return { post: (m: unknown) => api.postMessage(m) }; })()
  : { post: (m: unknown) => window.dispatchEvent(new CustomEvent('cadlens-to-host', { detail: m })) };

const $ = (id: string) => document.getElementById(id)!;
const cadEl = $('cad'), statusEl = $('status'), statsEl = $('stats'), titleEl = $('title'), overlay = $('overlay');

let viewer: Viewer | null = null;
let display: Display | null = null;
let theme: Theme = cfg.theme;
let lastLoad: LoadMsg | null = null;
let reqId = 0;
const TREE_W = 240;

// ---------- worker ----------
let workerReady: Promise<Worker> | null = null;
function getWorker(): Promise<Worker> {
  if (!workerReady) workerReady = (async () => {
    setStatus('Starting…');
    const [occtJs, workerJs, wasm] = await Promise.all([
      fetch(cfg.occtJs).then((r) => r.text()),
      fetch(cfg.worker).then((r) => r.text()),
      fetch(cfg.occtWasm).then((r) => r.arrayBuffer()),
    ]);
    // occt-import-js checks for node via `process`; in a worker it must take the browser path
    const blob = new Blob([occtJs, '\n;\n', workerJs], { type: 'text/javascript' });
    const w = new Worker(URL.createObjectURL(blob));
    w.postMessage({ type: 'init', wasm }, [wasm]);
    return w;
  })();
  return workerReady;
}

// ---------- UI ----------
function setStatus(text: string, kind: 'info' | 'error' = 'info') {
  statusEl.textContent = text;
  statusEl.className = kind;
}
function showOverlay(text: string | null, error = false) {
  overlay.style.display = text ? 'flex' : 'none';
  overlay.className = error ? 'error' : '';
  overlay.querySelector('.msg')!.textContent = text ?? '';
}

function sizes() {
  const top = $('top').getBoundingClientRect().height;
  const w = Math.max(300, window.innerWidth);
  const h = Math.max(200, window.innerHeight - top);
  return { cadWidth: w - TREE_W - 14, height: h - 46, treeWidth: TREE_W };
}

function createViewer() {
  cadEl.innerHTML = '';
  const s = sizes();
  display = new Display(cadEl, {
    ...s, theme, pinning: false, glass: false, tools: true,
    measureTools: true, selectTool: true, explodeTool: true, zebraTool: true, studioTool: false, zscaleTool: false,
    keymap: { shift: 'shiftKey', ctrl: 'ctrlKey', meta: 'metaKey' },
  } as never);
  viewer = new Viewer(display, { ...s, theme, measureTools: true, selectTool: true, explodeTool: true, zebraTool: true, studioTool: false } as never, () => {});
}

let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => { if (viewer) { const s = sizes(); viewer.resizeCadView(s.cadWidth, s.treeWidth, s.height, false); } }, 120);
});

$('btnReload').addEventListener('click', () => host.post({ type: 'reload' }));

// point-to-point ruler (our own tool, next to the viewer's built-in measure tools)
const ruler = new Ruler(() => (viewer && viewer.ready ? (viewer as never) : null), (on) => $('btnRuler').classList.toggle('on', on));
$('btnRuler').addEventListener('click', () => ruler.setActive(!ruler.active));
// handle for automated browser tests
(window as unknown as { __cadlens: unknown }).__cadlens = { ruler, get viewer() { return viewer; } };
$('btnText').addEventListener('click', () => host.post({ type: 'openText' }));

// ---------- loading ----------
async function load(m: LoadMsg) {
  lastLoad = m;
  const id = ++reqId;
  titleEl.textContent = m.name + '.' + m.ext;
  ($('btnText') as HTMLButtonElement).style.display = m.textViewAvailable ? '' : 'none';
  if (!viewer) showOverlay('Loading…');
  setStatus('Loading…');
  try {
    const w = await getWorker();
    const bytes = toBytes(m.data);
    const size = bytes.byteLength;
    const copy = bytes.slice().buffer; // own copy, transferred to the worker
    const result = await new Promise<{ shapes: unknown; stats: Record<string, number>; ms: number }>((resolve, reject) => {
      const onMsg = (ev: MessageEvent) => {
        const r = ev.data;
        if (r.id !== id) return;
        if (r.progress) { setStatus(r.progress); if (overlay.style.display !== 'none') showOverlay(r.progress); return; }
        w.removeEventListener('message', onMsg);
        r.ok ? resolve(r) : reject(new Error(r.error));
      };
      w.addEventListener('message', onMsg);
      w.postMessage({ type: 'load', id, name: m.name, ext: m.ext, data: copy, quality: m.quality }, [copy]);
    });
    if (id !== reqId) return; // a newer load started
    render(result.shapes, m.keepCamera);
    const st = result.stats;
    statsEl.textContent = `${st.parts} part${st.parts === 1 ? '' : 's'} · ${st.faces} faces · ${st.edges} edges · ${st.triangles.toLocaleString()} triangles · ${(size / 1048576).toFixed(1)} MB`;
    setStatus(`Loaded in ${(result.ms / 1000).toFixed(1)} s`);
    showOverlay(null);
    host.post({ type: 'loaded', stats: st });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    setStatus(msg, 'error');
    if (!viewer || overlay.style.display !== 'none') showOverlay(`Could not open this file.\n${msg}`, true);
    host.post({ type: 'error', message: msg });
  }
}

function render(shapes: unknown, keepCamera: boolean) {
  let cam: { p: number[]; q: number[]; t: number[]; z: number } | null = null;
  if (keepCamera && viewer && viewer.ready) {
    try { cam = { p: viewer.getCameraPosition(), q: viewer.getCameraQuaternion(), t: viewer.getCameraTarget(), z: viewer.getCameraZoom() }; } catch { cam = null; }
  }
  if (viewer) { try { viewer.clear(); } catch { /* ignore */ } }
  else createViewer();
  viewer!.render(shapes as never, { edgeColor: 0x707070, ambientIntensity: 1.0, directIntensity: 1.1, metalness: 0.3, roughness: 0.65, defaultOpacity: 0.5, normalLen: 0 } as never,
    { up: 'Z', ortho: true, control: 'orbit', ...(cam ? { position: cam.p, quaternion: cam.q, target: cam.t, zoom: cam.z } : {}) } as never);
  ruler.attach(shapes);
}

window.addEventListener('message', (ev: MessageEvent<HostMsg>) => {
  const m = ev.data;
  if (!m || typeof m !== 'object') return;
  if (m.type === 'load') void load(m);
  else if (m.type === 'theme') {
    theme = m.theme;
    document.body.dataset.theme = theme;
    if (display) { try { (display as unknown as { setTheme(t: string): void }).setTheme(theme); } catch { /* ignore */ } }
  } else if (m.type === 'status') setStatus(m.text);
  else if (m.type === 'reloadRequest') { setStatus('Reloading…'); host.post({ type: 'reload' }); }
});

document.body.dataset.theme = theme;
void getWorker().catch((e) => { setStatus(String(e), 'error'); showOverlay(`Could not start the STEP reader.\n${e}`, true); });
host.post({ type: 'ready' });
void lastLoad;
