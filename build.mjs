// Build CadLens: extension host (Node/CJS), webview bundle and worker (browser/IIFE), static assets.
// Usage: node build.mjs [--watch] [--production]
import { build, context } from 'esbuild';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes('--watch');
const prod = process.argv.includes('--production');
const out = join(root, 'dist');
const web = join(out, 'webview');

rmSync(out, { recursive: true, force: true });
mkdirSync(web, { recursive: true });

const common = { bundle: true, sourcemap: !prod, minify: prod, logLevel: 'info', absWorkingDir: root };
const configs = [
  { ...common, entryPoints: ['src/extension/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', target: 'node18', external: ['vscode'] },
  { ...common, entryPoints: ['src/webview/main.ts'], outfile: 'dist/webview/main.js', platform: 'browser', format: 'iife', target: 'es2022' },
  { ...common, entryPoints: ['src/webview/worker.ts'], outfile: 'dist/webview/worker.js', platform: 'browser', format: 'iife', target: 'es2022', sourcemap: false },
];

const assets = [
  ['node_modules/occt-import-js/dist/occt-import-js.js', 'occt-import-js.js'],
  ['node_modules/occt-import-js/dist/occt-import-js.wasm', 'occt-import-js.wasm'],
  ['node_modules/occt-import-js/dist/license.occt-import-js.txt', 'license.occt-import-js.txt'],
  ['node_modules/occt-import-js/dist/license.occt.txt', 'license.occt.txt'],
  ['node_modules/three-cad-viewer/dist/three-cad-viewer.css', 'three-cad-viewer.css'],
  ['node_modules/three-cad-viewer/LICENSE', 'license.three-cad-viewer.txt'],
  ['src/webview/cadlens.css', 'cadlens.css'],
];
for (const [src, dst] of assets) copyFileSync(join(root, src), join(web, dst));

if (watch) {
  for (const c of configs) await (await context(c)).watch();
  console.log('watching…');
} else {
  await Promise.all(configs.map((c) => build(c)));
}
