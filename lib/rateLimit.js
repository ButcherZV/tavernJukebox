/** Allows `max` hits per key within a sliding window. Kept in memory. */
export function createLimiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((time) => now - time < windowMs);
    const allowed = recent.length < max;
    if (allowed) recent.push(now);
    hits.set(key, recent);
    if (hits.size > 10_000) {
      for (const [k, times] of hits) if (now - times.at(-1) >= windowMs) hits.delete(k);
    }
    return allowed;
  };
}
