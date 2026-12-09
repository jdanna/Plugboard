// Percentiles, a seeded random generator, and the result line.

/** The p-th percentile of `xs` (nearest rank), NaN for an empty list. */
export function pct(xs, p) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

/** mulberry32: the same seed gives the same sequence, so two runs do the same actions. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Print one JSON line. */
export function emit(out) {
  console.log(JSON.stringify(out));
  return out;
}

/** The result of a run: requests a second, latency percentiles in ms (all and per kind), errors by kind. */
export function summarize(name, lat, errors, seconds, extra = {}) {
  const all = Object.values(lat).flat();
  const by = Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, { n: v.length, p50: Math.round(pct(v, 50)), p95: Math.round(pct(v, 95)), p99: Math.round(pct(v, 99)) }]));
  return { name, rps: +(all.length / seconds).toFixed(1), n: all.length, p50: Math.round(pct(all, 50)), p95: Math.round(pct(all, 95)),
    p99: Math.round(pct(all, 99)), errors, by, ...extra };
}
