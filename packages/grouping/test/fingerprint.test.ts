import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FINGERPRINT_VERSION, computeFingerprint, describeIssue, sha256Hex } from '@faro/grouping';
import { ROOTS, groupingCorpus } from './grouping-corpus.js';

const fp = (c: (typeof groupingCorpus)[number]) => computeFingerprint(c.event, { roots: ROOTS });

describe('sha256Hex', () => {
  it('matches known vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('matches node:crypto for arbitrary strings, including multi-block and non-ASCII', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 300 }), (s) => {
        expect(sha256Hex(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
      }),
    );
  });
});

describe('grouping corpus', () => {
  it('has at least 60 labelled cases and unique ids', () => {
    expect(groupingCorpus.length).toBeGreaterThanOrEqual(60);
    expect(new Set(groupingCorpus.map((c) => c.id)).size).toBe(groupingCorpus.length);
  });

  it('reaches 100 % pairwise precision and recall', () => {
    const results = groupingCorpus.map((c) => ({ c, hash: fp(c).hash }));
    let tp = 0;
    let fpCount = 0;
    let fn = 0;
    const mistakes: string[] = [];
    for (let i = 0; i < results.length; i++) {
      for (let j = i + 1; j < results.length; j++) {
        const a = results[i]!;
        const b = results[j]!;
        const expected = a.c.group === b.c.group;
        const actual = a.hash === b.hash;
        if (expected && actual) tp++;
        else if (!expected && actual) {
          fpCount++;
          mistakes.push(`over-grouped: ${a.c.id} + ${b.c.id}`);
        } else if (expected && !actual) {
          fn++;
          mistakes.push(`under-grouped: ${a.c.id} / ${b.c.id}`);
        }
      }
    }
    const precision = tp / (tp + fpCount || 1);
    const recall = tp / (tp + fn || 1);
    process.stdout.write(
      `grouping corpus: ${results.length} cases, precision ${(precision * 100).toFixed(1)} %, recall ${(recall * 100).toFixed(1)} %\n`,
    );
    expect(mistakes).toEqual([]);
    expect(precision).toBe(1);
    expect(recall).toBe(1);
  });

  it('uses the expected rule for representative cases', () => {
    const rule = (id: string) => fp(groupingCorpus.find((c) => c.id === id)!).rule;
    expect(rule('g1-a')).toBe('in-app-frames');
    expect(rule('g1-e')).toBe('in-app-frames');
    expect(rule('g7-a')).toBe('message');
    expect(rule('g11-a')).toBe('custom');
    expect(rule('g18-a')).toBe('type');
    expect(rule('g18-c')).toBe('type');
  });

  it('keeps fingerprints frozen for v1 (bump FINGERPRINT_VERSION to change them)', () => {
    expect(FINGERPRINT_VERSION).toBe(1);
    const snapshot = Object.fromEntries(groupingCorpus.map((c) => [c.id, fp(c).hash]));
    expect(snapshot).toMatchSnapshot();
  });
});

describe('computeFingerprint', () => {
  it('returns a 32-hex hash, the canonical input and the version', () => {
    const f = computeFingerprint({ exception: { type: 'Error', message: 'x', stack: [] } });
    expect(f.hash).toMatch(/^[0-9a-f]{32}$/);
    expect(f.input).toBe('v1|message|Error|x');
    expect(f.version).toBe(1);
  });

  it('escapes separators so parts cannot collide', () => {
    const a = computeFingerprint({ message: 'x', fingerprint: ['a|b'] });
    const b = computeFingerprint({ message: 'x', fingerprint: ['a', 'b'] });
    expect(a.hash).not.toBe(b.hash);
  });

  it('ignores empty custom parts', () => {
    const f = computeFingerprint({ message: 'x', fingerprint: [''] });
    expect(f.rule).toBe('message');
  });

  it('honours frameCount', () => {
    const stack = ['a', 'b', 'c'].map((f) => ({ file: `src/${f}.ts`, function: f }));
    const ev = (last: string) => ({
      exception: {
        type: 'E',
        message: '',
        stack: [...stack, { file: 'src/z.ts', function: last }],
      },
    });
    expect(computeFingerprint(ev('x'), { frameCount: 3 }).hash).toBe(
      computeFingerprint(ev('y'), { frameCount: 3 }).hash,
    );
    expect(computeFingerprint(ev('x')).hash).not.toBe(computeFingerprint(ev('y')).hash);
  });

  it('is deterministic and never throws on arbitrary input', () => {
    const frame = fc.record(
      {
        file: fc.string({ maxLength: 40 }),
        function: fc.string({ maxLength: 20 }),
        line: fc.nat(),
        inApp: fc.boolean(),
      },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(
        fc.string({ maxLength: 20 }),
        fc.string({ maxLength: 100 }),
        fc.array(frame, { maxLength: 10 }),
        (type, message, stack) => {
          const input = { exception: { type, message, stack } };
          expect(computeFingerprint(input)).toEqual(computeFingerprint(structuredClone(input)));
        },
      ),
    );
  });
});

describe('describeIssue', () => {
  it('builds title and culprit from the top in-app frame', () => {
    const d = describeIssue(
      {
        exception: {
          type: 'TypeError',
          message: 'bad\nsecond line',
          stack: [
            { file: '/srv/app/node_modules/x/y.js', function: 'vendor' },
            { file: '/srv/app/src/a.ts', function: 'async run' },
          ],
        },
      },
      { roots: ['/srv/app'] },
    );
    expect(d).toEqual({ title: 'TypeError: bad', culprit: 'run (src/a.ts)' });
  });

  it('handles message events and empty messages', () => {
    expect(describeIssue({ message: 'hello' })).toEqual({ title: 'hello' });
    expect(describeIssue({ message: '' })).toEqual({ title: '(empty message)' });
    expect(describeIssue({ exception: { type: 'AbortError', message: '', stack: [] } })).toEqual({
      title: 'AbortError',
    });
  });
});
