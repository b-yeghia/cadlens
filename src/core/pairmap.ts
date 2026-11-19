// Small open-addressing hash maps on typed arrays. Used for vertex welding and
// edge matching on large meshes, where JS Map with millions of keys is slow.

/** Map (a, b) int pair -> slot index. Keys are non-negative int32. */
export class PairMap {
  private ka: Int32Array;
  private kb: Int32Array;
  private val: Int32Array;
  private mask: number;
  size = 0;

  constructor(expected: number) {
    let cap = 16;
    while (cap < expected * 2) cap <<= 1;
    this.ka = new Int32Array(cap).fill(-1);
    this.kb = new Int32Array(cap);
    this.val = new Int32Array(cap);
    this.mask = cap - 1;
  }

  private slot(a: number, b: number): number {
    let h = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b + 0x7f4a7c15, 0x85ebca77)) >>> 0;
    h ^= h >>> 15;
    let i = h & this.mask;
    while (this.ka[i] !== -1 && (this.ka[i] !== a || this.kb[i] !== b)) i = (i + 1) & this.mask;
    return i;
  }

  /** Returns the existing value, or stores `value` and returns -1. */
  getOrSet(a: number, b: number, value: number): number {
    const i = this.slot(a, b);
    if (this.ka[i] !== -1) return this.val[i];
    this.ka[i] = a;
    this.kb[i] = b;
    this.val[i] = value;
    this.size++;
    return -1;
  }
}

/**
 * Weld vertices that share a position (within a tolerance).
 * Returns weld ids per vertex (0..count-1) and the number of unique positions.
 */
export function weldPositions(pos: ArrayLike<number>, tol: number): { ids: Int32Array; count: number } {
  const n = pos.length / 3;
  const ids = new Int32Array(n);
  let cap = 16;
  while (cap < n * 2) cap <<= 1;
  const mask = cap - 1;
  const table = new Int32Array(cap).fill(-1); // weld id stored per slot
  const qx = new Int32Array(n), qy = new Int32Array(n), qz = new Int32Array(n); // per weld id
  const inv = 1 / tol;
  let count = 0;
  for (let v = 0; v < n; v++) {
    const x = Math.round(pos[v * 3] * inv), y = Math.round(pos[v * 3 + 1] * inv), z = Math.round(pos[v * 3 + 2] * inv);
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0;
    h ^= h >>> 13;
    let i = h & mask;
    for (;;) {
      const w = table[i];
      if (w === -1) {
        table[i] = count; qx[count] = x; qy[count] = y; qz[count] = z;
        ids[v] = count++;
        break;
      }
      if (qx[w] === x && qy[w] === y && qz[w] === z) { ids[v] = w; break; }
      i = (i + 1) & mask;
    }
  }
  return { ids, count };
}
