// Small, dependency-free deterministic hash. We use a stateless hash instead of
// a stateful PRNG so that probe cadence differences between two policy runs do
// not desynchronise unrelated noise streams.
export function hash01(seed, a, b = 0, c = 0) {
  let h = 2166136261 >>> 0;
  for (const v of [seed, a, b, c]) {
    let x = (v | 0) >>> 0;
    h ^= x & 0xff; h = Math.imul(h, 16777619);
    h ^= (x >>> 8) & 0xff; h = Math.imul(h, 16777619);
    h ^= (x >>> 16) & 0xff; h = Math.imul(h, 16777619);
    h ^= (x >>> 24) & 0xff; h = Math.imul(h, 16777619);
  }
  h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
