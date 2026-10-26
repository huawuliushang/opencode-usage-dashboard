export function createRateLimiter({ windowMs, max }) {
  const buckets = new Map();
  let lastSweep = 0;

  return {
    hit(key, now = Date.now()) {
      if (now - lastSweep >= windowMs) {
        for (const [k, bucket] of buckets) {
          if (now - bucket.start >= windowMs) buckets.delete(k);
        }
        lastSweep = now;
      }
      const bucket = buckets.get(key);
      if (!bucket || now - bucket.start >= windowMs) {
        buckets.set(key, { start: now, count: 1 });
        return { allowed: true, retryAfter: 0 };
      }
      bucket.count += 1;
      if (bucket.count > max) {
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000)),
        };
      }
      return { allowed: true, retryAfter: 0 };
    },
    reset(key) {
      buckets.delete(key);
    },
  };
}
