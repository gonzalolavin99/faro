export interface RateLimitResult {
  ok: boolean;
  /** Seconds until enough tokens are available (only when !ok). */
  retryAfterS: number;
}

export interface RateLimiter {
  /** Take `n` tokens from `key`'s bucket, refilled at `perMinute` with burst `perMinute`. */
  take(key: string, n: number, perMinute: number): RateLimitResult | Promise<RateLimitResult>;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Token bucket per key, in process memory: zero IO on the ingest path. Correct for a single
 * node; multi-node deployments use the Redis limiter (FA-22) so limits are shared.
 */
export class MemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 100_000,
  ) {}

  take(key: string, n: number, perMinute: number): RateLimitResult {
    const now = this.now();
    const capacity = perMinute;
    const perMs = perMinute / 60_000;
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.buckets.clear();
      b = { tokens: capacity, updatedAt: now };
      this.buckets.set(key, b);
    } else {
      b.tokens = Math.min(capacity, b.tokens + (now - b.updatedAt) * perMs);
      b.updatedAt = now;
    }
    if (n <= b.tokens) {
      b.tokens -= n;
      return { ok: true, retryAfterS: 0 };
    }
    const missing = Math.min(n, capacity) - b.tokens;
    return { ok: false, retryAfterS: Math.max(1, Math.ceil(missing / perMs / 1000)) };
  }
}
