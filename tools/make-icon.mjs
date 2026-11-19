// Generates images/icon.png (256x256, isometric cube) with no dependencies. Usage: node tools/make-icon.mjs
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const N = 256, SS = 3, root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cx = N / 2, cy = N / 2 + 4, r = 84, h = r * 0.5, w = r * Math.sqrt(3) / 2;
// top, left, right faces of an isometric cube
const P = { t: [cx, cy - r], tr: [cx + w, cy - h], br: [cx + w, cy + h], b: [cx, cy + r], bl: [cx - w, cy + h], tl: [cx - w, cy - h], c: [cx, cy] };
const faces = [
  { poly: [P.t, P.tr, P.c, P.tl], col: [120, 200, 255] },
  { poly: [P.tl, P.c, P.b, P.bl], col: [40, 120, 200] },
  { poly: [P.c, P.tr, P.br, P.b], col: [20, 80, 150] },
];
const inside = (poly, x, y) => { let s = 0; for (let i = 0; i < 4; i++) { const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % 4]; const c = (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1); if (c !== 0) s = s || Math.sign(c); if (Math.sign(c) * s < 0) return false; } return true; };
const rr = (x, y) => { const m = 8, rad = 36; const dx = Math.max(m + rad - x, 0, x - (N - m - rad)), dy = Math.max(m + rad - y, 0, y - (N - m - rad)); return dx * dx + dy * dy <= rad * rad; };
const raw = Buffer.alloc((N * 4 + 1) * N);
for (let y = 0; y < N; y++) {
  raw[y * (N * 4 + 1)] = 0;
  for (let x = 0; x < N; x++) {
    let R = 0, G = 0, B = 0, A = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const px = x + (sx + 0.5) / SS, py = y + (sy + 0.5) / SS;
      let c = null;
      if (rr(px, py)) { c = [30, 30, 30]; for (const f of faces) if (inside(f.poly, px, py)) c = f.col; }
      if (c) { R += c[0]; G += c[1]; B += c[2]; A += 255; }
    }
    const k = SS * SS, o = y * (N * 4 + 1) + 1 + x * 4, a = A / k;
    raw[o] = a ? Math.round(R / (A / 255)) : 0; raw[o + 1] = a ? Math.round(G / (A / 255)) : 0; raw[o + 2] = a ? Math.round(B / (A / 255)) : 0; raw[o + 3] = Math.round(a);
  }
}
const crcT = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc = (b) => { let c = -1; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6;
mkdirSync(join(root, 'images'), { recursive: true });
writeFileSync(join(root, 'images/icon.png'), Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
console.log('wrote images/icon.png');
