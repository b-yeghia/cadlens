// CadLens core tests: node test/run-tests.mjs [extra model files...]
// Bundles src/core with esbuild, then converts fixtures and checks the results.
import { build } from 'esbuild';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const tmp = mkdtempSync(join(tmpdir(), 'cadlens-test-'));
const out = join(tmp, 'core.cjs');
await build({ stdin: { contents: "export * from './src/core/convert'; export * from './src/core/stl';", resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'error' });
const core = require(out);
const occt = await require('occt-import-js')();

let failed = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  ' + info : ''}`); if (!ok) failed++; };
const count = (arr, v) => Array.from(arr).filter((x) => x === v).length;
const leaves = (p, acc = []) => { if (p.shape) acc.push(p); (p.parts || []).forEach((c) => leaves(c, acc)); return acc; };

// 1. Binary STL cube (12 triangles) -> 6 planar faces, 12 straight edges, 8 vertices
{
  const v = [[0,0,0],[10,0,0],[10,10,0],[0,10,0],[0,0,10],[10,0,10],[10,10,10],[0,10,10]];
  const f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  const buf = Buffer.alloc(84 + f.length * 50); buf.writeUInt32LE(f.length, 80);
  f.forEach((t, i) => t.forEach((vi, k) => v[vi].forEach((c, j) => buf.writeFloatLE(c, 84 + i * 50 + 12 + k * 12 + j * 4))));
  const pos = core.parseStl(new Uint8Array(buf));
  const { shapes, stats } = core.stlToShapes(pos, 'cube.stl');
  const s = leaves(shapes)[0].shape;
  check('STL binary cube: 6 faces', stats.faces === 6, JSON.stringify(stats));
  check('STL binary cube: 12 edges, all lines', stats.edges === 12 && count(s.edge_types, 0) === 12);
  check('STL binary cube: 8 vertices', stats.vertices === 8);
  check('STL binary cube: all faces planar', count(s.face_types, 0) === 6);
  check('STL binary cube: triangles grouped per face', Array.from(s.triangles_per_face).every((n) => n === 2));
  // ASCII version of the same cube
  let txt = 'solid cube\n';
  f.forEach((t) => { txt += ' facet normal 0 0 0\n  outer loop\n'; t.forEach((vi) => (txt += `   vertex ${v[vi].join(' ')}\n`)); txt += '  endloop\n endfacet\n'; });
  txt += 'endsolid cube\n';
  const r2 = core.stlToShapes(core.parseStl(new TextEncoder().encode(txt)), 'cube');
  check('STL ASCII cube: same result', r2.stats.faces === 6 && r2.stats.edges === 12);
}

// 2. STEP fixtures
function step(file) {
  const t0 = Date.now();
  const data = readFileSync(file);
  const res = occt.ReadStepFile(new Uint8Array(data), { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.001, angularDeflection: 0.5 });
  const t1 = Date.now();
  const r = core.occtToShapes(res, basename(file, extname(file)));
  return { res, ...r, ms: [t1 - t0, Date.now() - t1] };
}
{
  const r = step(join(root, 'test/fixtures/rounded-cube.step'));
  const s = leaves(r.shapes).map((p) => p.shape);
  const faceTypes = s.flatMap((x) => Array.from(x.face_types)), edgeTypes = s.flatMap((x) => Array.from(x.edge_types));
  check('STEP rounded cube: read ok', r.res.success, JSON.stringify(r.stats));
  check('STEP rounded cube: faces = B-rep faces', r.stats.faces === r.res.meshes.reduce((n, m) => n + m.brep_faces.length, 0));
  check('STEP rounded cube: planar faces found', faceTypes.includes(0), `types=${[...new Set(faceTypes)]}`);
  check('STEP rounded cube: edges found, incl. lines and arcs', edgeTypes.includes(0) && edgeTypes.includes(1), `edges=${edgeTypes.length} types=${[...new Set(edgeTypes)]}`);
}
if (existsSync(join(root, 'test/fixtures/as1-oc-214.stp'))) {
  const r = step(join(root, 'test/fixtures/as1-oc-214.stp'));
  check('STEP assembly as1-oc-214: read ok', r.res.success, `${JSON.stringify(r.stats)} read=${r.ms[0]}ms convert=${r.ms[1]}ms`);
  check('STEP assembly as1-oc-214: tree has groups and parts', r.stats.parts >= 10 && (r.shapes.parts || []).some((p) => p.parts));
  const ids = []; (function walk(p) { ids.push(p.id); (p.parts || []).forEach(walk); })(r.shapes);
  check('STEP assembly: ids unique and slash paths', new Set(ids).size === ids.length && ids.every((i) => i.startsWith('/')));
}

// 3. Extra files given on the command line (stats and timing only)
for (const f of process.argv.slice(2)) {
  const ext = extname(f).toLowerCase();
  const t0 = Date.now();
  if (ext === '.stl') {
    const r = core.stlToShapes(core.parseStl(new Uint8Array(readFileSync(f))), basename(f));
    console.log(`INFO  ${basename(f)}: ${JSON.stringify(r.stats)} in ${Date.now() - t0} ms`);
  } else {
    const r = step(f);
    console.log(`INFO  ${basename(f)}: ok=${r.res.success} ${JSON.stringify(r.stats)} read=${r.ms[0]}ms convert=${r.ms[1]}ms`);
  }
}

rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} test(s) FAILED` : '\nAll tests passed');
process.exit(failed ? 1 : 0);
