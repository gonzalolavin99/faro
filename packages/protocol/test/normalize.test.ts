import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  LIMITS,
  TRUNCATION_MARK,
  normalizeEvent,
  truncate,
  truncateFrames,
  utf8ByteLength,
  type Frame,
} from '@faro/protocol';
import { baseEvent } from './helpers.js';

const frames = (n: number): Frame[] => Array.from({ length: n }, (_, i) => ({ line: i }));

describe('truncate', () => {
  it('leaves short strings untouched', () => {
    expect(truncate('abc', 3)).toBe('abc');
  });
  it('appends the mark and respects the max', () => {
    const t = truncate('abcdef', 4);
    expect(t).toBe(`abc${TRUNCATION_MARK}`);
    expect(t.length).toBe(4);
  });
  it('never splits a surrogate pair', () => {
    const t = truncate('a😀😀😀', 3); // 'a' + high surrogate would be cut
    expect(t).toBe(`a${TRUNCATION_MARK}`);
  });
});

describe('utf8ByteLength', () => {
  it('matches Buffer.byteLength for arbitrary strings', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (s) => {
        expect(utf8ByteLength(s)).toBe(Buffer.byteLength(s, 'utf8'));
      }),
    );
  });
});

describe('truncateFrames', () => {
  it('keeps first and last half', () => {
    const out = truncateFrames(frames(250));
    expect(out).toHaveLength(LIMITS.maxFrames);
    expect(out[0]?.line).toBe(0);
    expect(out[49]?.line).toBe(49);
    expect(out[50]?.line).toBe(200);
    expect(out[99]?.line).toBe(249);
  });
  it('does not touch short stacks', () => {
    expect(truncateFrames(frames(3))).toEqual(frames(3));
  });
});

describe('normalizeEvent', () => {
  it('truncates messages, stacks and breadcrumbs', () => {
    const e = normalizeEvent(
      baseEvent({
        exception: { type: 'Error', message: 'x'.repeat(20_000), stack: frames(500) },
        breadcrumbs: Array.from({ length: 80 }, (_, i) => ({
          timestamp: '2026-12-06T10:00:00Z',
          category: 'custom' as const,
          message: String(i),
        })),
      }),
    );
    expect(e.exception?.message.length).toBe(LIMITS.maxMessageLength);
    expect(e.exception?.stack).toHaveLength(LIMITS.maxFrames);
    expect(e.breadcrumbs).toHaveLength(LIMITS.maxBreadcrumbs);
    expect(e.breadcrumbs?.at(-1)?.message).toBe('79'); // newest kept
  });

  it('drops invalid or excess tags and truncates values', () => {
    const tags: Record<string, string> = {
      'bad key': 'x',
      ['k'.repeat(40)]: 'x',
      ok: 'v'.repeat(500),
    };
    for (let i = 0; i < 30; i++) tags[`t${i}`] = 'x';
    const e = normalizeEvent(baseEvent({ tags }));
    expect(Object.keys(e.tags ?? {})).toHaveLength(LIMITS.maxTags);
    expect(e.tags).not.toHaveProperty('bad key');
    expect(e.tags?.ok).toHaveLength(LIMITS.maxTagValueLength);
  });

  it('replaces oversized extra with a marker', () => {
    const e = normalizeEvent(baseEvent({ extra: { blob: 'x'.repeat(LIMITS.maxExtraBytes) } }));
    expect(e.extra).toMatchObject({ _faroTruncated: true });
  });

  it('keeps small extra as-is', () => {
    expect(normalizeEvent(baseEvent({ extra: { a: 1 } })).extra).toEqual({ a: 1 });
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 10_000 }), fc.nat({ max: 300 }), (msg, n) => {
        const once = normalizeEvent(
          baseEvent({ exception: { type: 'E', message: msg, stack: frames(n) }, tags: { a: msg } }),
        );
        expect(normalizeEvent(once)).toEqual(once);
      }),
    );
  });
});
