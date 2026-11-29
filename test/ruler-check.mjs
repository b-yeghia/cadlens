// Ruler test in a real browser: loads a 40 x 20 x 10 mm box (and a STEP with holes), clicks with
// real mouse events (DevTools Input.dispatchMouseEvent) and checks the measurements.
// Needs the localhost server rooted at the repository root (see CONTRIBUTING.md). Usage: node test/ruler-check.mjs
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const boxFile = join(root, 'test/fixtures/box-40x20x10.stl');
if (!existsSync(boxFile)) {
  // binary STL box from (0,0,0) to (40,20,10)
  const v = [[0,0,0],[40,0,0],[40,20,0],[0,20,0],[0,0,10],[40,0,10],[40,20,10],[0,20,10]];
  const f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  const buf = Buffer.alloc(84 + f.length * 50); buf.writeUInt32LE(f.length, 80);
  f.forEach((t, i) => t.forEach((vi, k) => v[vi].forEach((c, j) => buf.writeFloatLE(c, 84 + i * 50 + 12 + k * 12 + j * 4))));
  writeFileSync(boxFile, buf);
}

const exe = (process.platform === 'win32'
  ? ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe']
  : ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']).find(existsSync);
if (!exe) { console.error('No Edge/Chrome found'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) failed++; };
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;

async function session(model) {
  const port = 9400 + Math.floor(Math.random() * 400);
  const prof = mkdtempSync(join(tmpdir(), 'cadlens-browser-'));
  const url = `http://127.0.0.1:8765/test/harness.html?file=/${model}`;
  const proc = spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--no-first-run', '--remote-allow-origins=*', '--window-size=1400,850', url], { stdio: 'ignore' });
  let page;
  for (let i = 0; i < 50 && !page; i++) { await sleep(200); try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && t.url.includes('harness')); } catch { /* starting */ } }
  if (!page) throw new Error('browser did not start');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('websocket failed')); });
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); setTimeout(() => pending.delete(i) && rej(new Error(method + ' timeout')), 20000); });
  const evaluate = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400)); return r.result?.result?.value; };
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) { if (/"loaded"|"error"/.test((await evaluate('document.title')) ?? '')) break; await sleep(300); }
  await sleep(800);
  const close = async () => { try { ws.close(); } catch { /* */ } proc.kill(); await sleep(400); try { rmSync(prof, { recursive: true, force: true }); } catch { /* locked */ } };
  // screen position of a world point
  const screen = (p) => evaluate(`(() => { const v = window.__cadlens.viewer; const cam = v.camera.getCamera(); const r = v.renderer.domElement.getBoundingClientRect();
    const q = new cam.position.constructor(${p.join(',')}).project(cam); return [r.left + (q.x + 1) / 2 * r.width, r.top + (1 - q.y) / 2 * r.height]; })()`);
  const click = async ([x, y]) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await sleep(60);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await sleep(120);
  };
  const last = () => evaluate(`(() => { const m = window.__cadlens.ruler.measurements.at(-1); return m && { dist: m.dist, a: m.a.kind, b: m.b.kind, extras: m.extras.join(' | ').replace(/<[^>]+>/g, ''), radius: m.a.radius || m.b.radius || 0 }; })()`);
  const count = () => evaluate('window.__cadlens.ruler.measurements.length');
  return { send, evaluate, screen, click, last, count, close, title: () => evaluate('document.title') };
}

const s = await session('test/fixtures/box-40x20x10.stl');
try {
  check('box loaded', /"loaded"/.test(await s.title()));
  await s.evaluate(`document.getElementById('btnRuler').click()`);
  check('ruler button toggles on', await s.evaluate(`document.getElementById('btnRuler').classList.contains('on')`));
  // collapse the results panel so it cannot cover the model while picking
  await s.evaluate(`document.querySelector('.ruler-panel [data-act="toggle"]').click()`);
  check('panel collapses', await s.evaluate(`window.__cadlens.ruler.collapsed && !document.querySelector('.ruler-panel .rl-hint')`));

  // vertex -> vertex along X (top face corners)
  await s.click(await s.screen([0, 0, 10])); await s.click(await s.screen([40, 0, 10]));
  let m = await s.last();
  check('vertex to vertex = 40 mm', m && m.a === 'vertex' && m.b === 'vertex' && near(m.dist, 40), JSON.stringify(m));

  // two points on the SAME face (top face, away from edges)
  await s.click(await s.screen([10, 5, 10])); await s.click(await s.screen([30, 15, 10]));
  m = await s.last();
  check('two points on the same face', m && m.a === 'face' && m.b === 'face' && near(m.dist, Math.hypot(20, 10), 0.05), JSON.stringify(m));
  check('same face reported as parallel, 0 mm apart', m && /Parallel faces: 0(\.0+)? mm/.test(m.extras), m && m.extras);

  // top face -> side face (x = 40): 90 degrees
  await s.click(await s.screen([20, 10, 10])); await s.click(await s.screen([40, 10, 5]));
  m = await s.last();
  check('top face to side face: angle 90°', m && m.a === 'face' && m.b === 'face' && /90\.00°/.test(m.extras), JSON.stringify(m));

  // vertex (40,20,0) -> top face plane: 10 mm
  await s.click(await s.screen([40, 20, 0])); await s.click(await s.screen([15, 8, 10]));
  m = await s.last();
  check('vertex to face plane = 10 mm', m && m.a === 'vertex' && m.b === 'face' && /to face plane: 10(\.0+)? mm/.test(m.extras), JSON.stringify(m));

  // midpoint snap on the top edge x = 40 (from (40,0,10) to (40,20,10))
  await s.click(await s.screen([40, 10, 10])); await s.click(await s.screen([0, 0, 10]));
  m = await s.last();
  check('midpoint snap', m && m.a === 'midpoint' && near(m.dist, Math.hypot(40, 10)), JSON.stringify(m));

  // Esc cancels a half-finished measurement; Clear removes all
  const before = await s.count();
  await s.click(await s.screen([5, 5, 10]));
  await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await s.click(await s.screen([30, 5, 10]));
  check('Esc cancels the first pick', (await s.count()) === before);
  check('collapsed panel shows only the header', await s.evaluate(`document.querySelectorAll('.ruler-panel .rl-row').length`) === 0);
  await s.evaluate(`document.querySelector('.ruler-panel [data-act="toggle"]').click()`);
  check('expanded panel lists measurements', await s.evaluate(`document.querySelectorAll('.ruler-panel .rl-row').length`) === before);
  const shot = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(tmpdir(), 'cadlens-ruler.png'), Buffer.from(shot.result.data, 'base64'));
  console.log('INFO  screenshot: ' + join(tmpdir(), 'cadlens-ruler.png'));
} finally { await s.close(); }

// circle centre snap on a STEP model with holes (rounded cube has arcs; as1 has round pins)
const AS1 = 'test/fixtures/as1-oc-214.stp';  // optional sample (not in the public repo)
const s2 = existsSync(AS1) ? await session(AS1) : null;
if (!s2) console.log('SKIP  circle centre snap (as1 sample not present)');
else try {
  await s2.evaluate(`document.getElementById('btnRuler').click()`);
  // find a circular edge centre in the loaded data and click at it, then at a vertex of another part
  const c = await s2.evaluate(`(() => { const r = window.__cadlens.ruler; const snaps = [];
    const v = window.__cadlens.viewer; const cam = v.camera.getCamera(); const rect = v.renderer.domElement.getBoundingClientRect();
    for (let y = rect.top + 40; y < rect.bottom - 40 && !snaps.length; y += 6) for (let x = rect.left + 40; x < rect.right - 40; x += 6) { const s = r.snapAt(x, y); if (s && s.kind === 'center') { snaps.push([x, y, s.radius]); break; } }
    return snaps[0] || null; })()`);
  check('circle centre snap found on as1 assembly', !!c, JSON.stringify(c));
  if (c) {
    await s2.click([c[0], c[1]]);
    await s2.click(await s2.screen([0, 0, 0]));
    const m = await s2.last();
    check('centre measurement reports the diameter', m && m.a === 'center' && /Circle Ø/.test(m.extras), JSON.stringify(m));
  }
} finally { await s2.close(); }

console.log(failed ? `\n${failed} ruler check(s) FAILED` : '\nAll ruler checks passed');
process.exit(failed ? 1 : 0);
