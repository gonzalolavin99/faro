import { describe, expect, it } from 'vitest';
import { MemoryRateLimiter, isSampledIn } from '../src/ingest/index.js';

describe('MemoryRateLimiter', () => {
  it('allows a burst up to the per-minute capacity, then asks to retry', () => {
    let t = 0;
    const rl = new MemoryRateLimiter(() => t);
    expect(rl.take('p', 60, 60).ok).toBe(true);
    const r = rl.take('p', 1, 60);
    expect(r).toEqual({ ok: false, retryAfterS: 1 });
    t += 1_000; // refills 1 token per second at 60/min
    expect(rl.take('p', 1, 60).ok).toBe(true);
  });

  it('computes Retry-After from the missing tokens', () => {
    const rl = new MemoryRateLimiter(() => 0);
    rl.take('p', 60, 60);
    expect(rl.take('p', 10, 60).retryAfterS).toBe(10);
  });

  it('keeps keys independent', () => {
    const rl = new MemoryRateLimiter(() => 0);
    rl.take('a', 5, 5);
    expect(rl.take('a', 1, 5).ok).toBe(false);
    expect(rl.take('b', 1, 5).ok).toBe(true);
  });
});

describe('isSampledIn', () => {
  const ids = Array.from(
    { length: 4_000 },
    (_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`,
  );

  it('is deterministic per event id and case-insensitive', () => {
    for (const id of ids.slice(0, 50)) {
      expect(isSampledIn(id, 0.3)).toBe(isSampledIn(id.toUpperCase(), 0.3));
    }
  });

  it('keeps roughly the configured fraction', () => {
    const kept = ids.filter((id) => isSampledIn(id, 0.25)).length / ids.length;
    expect(kept).toBeGreaterThan(0.2);
    expect(kept).toBeLessThan(0.3);
  });

  it('handles the edges', () => {
    expect(isSampledIn(ids[0]!, 1)).toBe(true);
    expect(isSampledIn(ids[0]!, 0)).toBe(false);
  });
});
