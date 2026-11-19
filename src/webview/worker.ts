// Background worker: reads STEP/IGES/BREP (occt-import-js WASM) or STL and converts to Shapes.
// The webview builds this worker from a Blob = occt-import-js.js text + this bundle, so it works
// inside VS Code webviews and Electron alike (no cross-origin worker URLs).

import { collectBuffers, occtToShapes, stlToShapes, OcctResult } from '../core/convert';
import { parseStl } from '../core/stl';

declare const occtimportjs: (opts: { wasmBinary: ArrayBuffer }) => Promise<{
  ReadStepFile(d: Uint8Array, p: unknown): OcctResult;
  ReadIgesFile(d: Uint8Array, p: unknown): OcctResult;
  ReadBrepFile(d: Uint8Array, p: unknown): OcctResult;
}>;

type Req = { type: 'init'; wasm: ArrayBuffer } | { type: 'load'; id: number; name: string; ext: string; data: ArrayBuffer; quality: string };

let occtPromise: ReturnType<typeof occtimportjs> | null = null;
let wasm: ArrayBuffer | null = null;

const QUALITY: Record<string, { linearDeflection: number; angularDeflection: number }> = {
  coarse: { linearDeflection: 0.003, angularDeflection: 0.8 },
  normal: { linearDeflection: 0.001, angularDeflection: 0.5 },
  fine: { linearDeflection: 0.0003, angularDeflection: 0.25 },
};

const post = (msg: unknown, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);

self.onmessage = async (ev: MessageEvent<Req>) => {
  const m = ev.data;
  if (m.type === 'init') { wasm = m.wasm; return; }
  if (m.type !== 'load') return;
  const t0 = performance.now();
  try {
    const bytes = new Uint8Array(m.data);
    let result;
    if (m.ext === 'stl') {
      post({ id: m.id, progress: 'Reading STL…' });
      result = stlToShapes(parseStl(bytes), m.name);
    } else {
      if (!occtPromise) {
        if (!wasm) throw new Error('STEP reader not initialised');
        post({ id: m.id, progress: 'Starting STEP reader…' });
        occtPromise = occtimportjs({ wasmBinary: wasm });
      }
      const occt = await occtPromise;
      post({ id: m.id, progress: `Reading ${m.ext.toUpperCase()} (${(bytes.byteLength / 1048576).toFixed(1)} MB)…` });
      const params = { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', ...(QUALITY[m.quality] ?? QUALITY.normal) };
      const res = m.ext === 'igs' || m.ext === 'iges' ? occt.ReadIgesFile(bytes, params)
        : m.ext === 'brep' ? occt.ReadBrepFile(bytes, params)
        : occt.ReadStepFile(bytes, params);
      if (!res || !res.success) throw new Error('The STEP reader could not read this file (it may be damaged or not a STEP file).');
      if (!res.meshes.length) throw new Error('The file has no solid or surface geometry to show.');
      post({ id: m.id, progress: 'Building edges and faces…' });
      result = occtToShapes(res, m.name);
    }
    post({ id: m.id, ok: true, shapes: result.shapes, stats: result.stats, ms: Math.round(performance.now() - t0) }, collectBuffers(result.shapes));
  } catch (e) {
    post({ id: m.id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
};
