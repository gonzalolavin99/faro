import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseStack } from '@faro/grouping';
import { stackCorpus } from './stack-corpus.js';

describe('parseStack corpus', () => {
  it.each(stackCorpus.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const parsed = parseStack(c.raw);
    expect(parsed.frames).toEqual(c.frames);
    expect(parsed.type).toBe(c.type);
    expect(parsed.message).toBe(c.message);
  });

  it('covers every engine', () => {
    expect(new Set(stackCorpus.map((c) => c.engine))).toEqual(new Set(['v8', 'gecko', 'jsc']));
  });
});

describe('parseStack robustness', () => {
  it('never throws and always returns a frame array', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2_000 }), (s) => {
        const r = parseStack(s);
        expect(Array.isArray(r.frames)).toBe(true);
      }),
    );
  });

  it('handles non-string input defensively', () => {
    expect(parseStack(undefined as unknown as string)).toEqual({ frames: [] });
  });

  it('parses the stack of a real Error thrown in this runtime', () => {
    function thrower(): never {
      throw new TypeError('real');
    }
    let stack = '';
    try {
      thrower();
    } catch (e) {
      stack = (e as Error).stack ?? '';
    }
    const r = parseStack(stack);
    expect(r.type).toBe('TypeError');
    expect(r.frames[0]?.function).toBe('thrower');
    expect(r.frames[0]?.file).toContain('parse-stack.test.ts');
  });

  it('is linear on pathological input', () => {
    const evil = `at ${'('.repeat(5_000)}${')'.repeat(5_000)}\n`.repeat(200);
    const start = performance.now();
    parseStack(evil);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
