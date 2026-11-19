// Render a model in the webview harness with headless Edge/Chrome and save a screenshot.
// Needs a localhost file server rooted at the repository root (python -m http.server 8765 --bind 127.0.0.1).
// Usage: node test/browser-check.mjs <model path under the repo root, e.g. test/fixtures/rounded-cube.step> <out.png> [width height] [uint8|arraybuffer|bufferjson]
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [model, outPng, W = '1400', H = '850', as = 'uint8'] = process.argv.slice(2);
const candidates = process.platform === 'win32'
  ? ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe']
  : ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
const exe = candidates.find(existsSync);
if (!exe) { console.error('No Edge/Chrome found'); process.exit(2); }
const port = 9333 + Math.floor(Math.random() * 500);
const prof = mkdtempSync(join(tmpdir(), 'cadlens-browser-'));
// model path is relative to the server root (repository root); a leading slash is optional
const url = `http://127.0.0.1:8765/test/harness.html?as=${as}&file=/${model.replace(/^\/+/, '')}`;
const proc = spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--no-first-run', '--remote-allow-origins=*', `--window-size=${W},${H}`, url], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ws, nextId = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++nextId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); setTimeout(() => { if (pending.delete(id)) rej(new Error(method + ' timed out')); }, 15000); });
const evaluate = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true })).result?.result?.value;

const watchdog = setTimeout(() => { console.error('watchdog: giving up after 150 s'); proc.kill(); process.exit(1); }, 150000);
try {
  let page;
  for (let i = 0; i < 50 && !page; i++) {
    await sleep(200);
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && t.url.includes('harness')); } catch { /* not up yet */ }
  }
  if (!page) throw new Error('browser did not start');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('websocket failed')); setTimeout(() => j(new Error('websocket timeout')), 10000); });
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await send('Page.enable');
  const t0 = Date.now();
  let title = '';
  while (Date.now() - t0 < 120000) {
    title = (await evaluate('document.title')) ?? '';
    if (/"loaded"|"error"|ERROR/.test(title)) break;
    await sleep(500);
  }
  await sleep(1500); // let the renderer settle
  const layout = await evaluate(`JSON.stringify({inner:[innerWidth,innerHeight], cad:(()=>{const r=document.querySelector('#cad').getBoundingClientRect();return [r.width,r.height]})(), canvas:(()=>{const c=document.querySelector('canvas');if(!c)return null;const r=c.getBoundingClientRect();return [r.left,r.top,r.width,r.height]})(), status:document.querySelector('#status').textContent, stats:document.querySelector('#stats').textContent})`);
  console.log(`result: ${title}\nlayout: ${layout}\nseconds: ${((Date.now() - t0) / 1000).toFixed(1)}`);
  const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
  writeFileSync(outPng, Buffer.from(shot.result.data, 'base64'));
  process.exitCode = /"loaded"/.test(title) ? 0 : 1;
} catch (e) {
  console.error(e); process.exitCode = 1;
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  clearTimeout(watchdog);
  proc.kill();
  await sleep(500);
  try { rmSync(prof, { recursive: true, force: true }); } catch { /* profile still locked */ }
}
