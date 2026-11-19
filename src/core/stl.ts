// STL reader (binary and ASCII). Returns non-indexed triangle positions.

export function parseStl(data: Uint8Array): Float32Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.byteLength >= 84) {
    const n = view.getUint32(80, true);
    if (84 + n * 50 === data.byteLength) return parseBinary(view, n);
  }
  const head = new TextDecoder().decode(data.subarray(0, Math.min(1024, data.byteLength))).trimStart().toLowerCase();
  if (head.startsWith('solid') && /facet|endsolid/.test(new TextDecoder().decode(data.subarray(0, Math.min(4096, data.byteLength))).toLowerCase())) {
    return parseAscii(new TextDecoder().decode(data));
  }
  if (data.byteLength >= 84) {
    // Binary with a wrong size field or trailing bytes: read as many whole triangles as fit.
    const n = Math.floor((data.byteLength - 84) / 50);
    return parseBinary(view, n);
  }
  throw new Error('Not a valid STL file');
}

function parseBinary(view: DataView, n: number): Float32Array {
  const out = new Float32Array(n * 9);
  let o = 84, k = 0;
  for (let t = 0; t < n; t++) {
    o += 12; // facet normal (recomputed later)
    for (let i = 0; i < 9; i++) { out[k++] = view.getFloat32(o, true); o += 4; }
    o += 2;
  }
  return out;
}

function parseAscii(text: string): Float32Array {
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  const vals: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) vals.push(+m[1], +m[2], +m[3]);
  if (vals.length === 0 || vals.length % 9 !== 0) throw new Error('ASCII STL has no complete triangles');
  return new Float32Array(vals);
}
