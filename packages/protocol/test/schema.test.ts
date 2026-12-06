import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LIMITS, parseEvent, parseEventBatch } from '@faro/protocol';
import { baseEvent } from './helpers.js';

const fixtures = (kind: 'valid' | 'invalid') => {
  const dir = join(import.meta.dirname, 'fixtures', kind);
  return readdirSync(dir).map((f) => [f, JSON.parse(readFileSync(join(dir, f), 'utf8'))] as const);
};

describe('parseEvent fixtures', () => {
  it.each(fixtures('valid'))('accepts %s', (_name, input) => {
    const r = parseEvent(input);
    expect(r.success ? [] : r.errors).toEqual([]);
  });

  it.each(fixtures('invalid'))('rejects %s with readable errors', (_name, input) => {
    const r = parseEvent(input);
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.errors.length).toBeGreaterThan(0);
      expect(r.errors.length).toBeLessThanOrEqual(10);
      for (const e of r.errors) expect(typeof e).toBe('string');
    }
  });
});

describe('parseEvent', () => {
  it('ignores unknown fields for forward compatibility', () => {
    const r = parseEvent({ ...baseEvent(), futureField: { a: 1 } });
    expect(r.success).toBe(true);
    if (r.success) expect(r.event).not.toHaveProperty('futureField');
  });

  it('returns path-prefixed errors', () => {
    const r = parseEvent({ ...baseEvent(), level: 'nope' });
    expect(r).toEqual({ success: false, errors: [expect.stringMatching(/^level: /) as string] });
  });

  it('rejects non-objects', () => {
    for (const input of [null, 42, 'event', []]) expect(parseEvent(input).success).toBe(false);
  });

  it('accepts a cause chain deeper than the limit and truncates it', () => {
    let ex = { type: 'Error', message: 'root', stack: [] } as Record<string, unknown>;
    for (let i = 0; i < 20; i++)
      ex = { type: 'Error', message: `level ${i}`, stack: [], cause: ex };
    const r = parseEvent({ ...baseEvent(), exception: ex });
    expect(r.success).toBe(true);
    if (!r.success) return;
    let depth = 0;
    let cur = r.event.exception;
    while (cur?.cause) {
      depth++;
      cur = cur.cause;
    }
    expect(depth).toBe(LIMITS.maxCauseDepth);
  });
});

describe('parseEventBatch', () => {
  it('accepts a single event', () => {
    const r = parseEventBatch(baseEvent());
    expect(Array.isArray(r) && r.length).toBe(1);
  });

  it('reports per-event results for arrays', () => {
    const r = parseEventBatch([baseEvent(), { nope: true }]);
    expect(Array.isArray(r)).toBe(true);
    if (Array.isArray(r)) expect(r.map((x) => x.success)).toEqual([true, false]);
  });

  it('rejects empty and oversized batches', () => {
    expect(parseEventBatch([])).toEqual({ success: false, errors: ['batch is empty'] });
    const big = Array.from({ length: LIMITS.maxEventsPerRequest + 1 }, () => baseEvent());
    expect(Array.isArray(parseEventBatch(big))).toBe(false);
  });
});
