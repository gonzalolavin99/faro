import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeMessage } from '@faro/grouping';

describe('normalizeMessage', () => {
  it.each([
    ['User 123 not found', 'User <num> not found'],
    ['Timeout after 30.5s', 'Timeout after <num>s'],
    ['Heap limit 512MB reached', 'Heap limit <num>MB reached'],
    ['Timeout after 30.5 s', 'Timeout after <num> s'],
    ['Order 9f1c2b8e-4c1a-4f7e-9a51-0d7c3a1b2c3d failed', 'Order <uuid> failed'],
    ['No user jane.doe@example.com', 'No user <email>'],
    ['GET https://api.example/v1/users/42?x=1 failed', 'GET <url> failed'],
    ['connect ECONNREFUSED 10.0.0.12:5432', 'connect ECONNREFUSED <ip>'],
    ['Segfault at 0x7ffd5e8c', 'Segfault at <hex>'],
    ['Document 507f1f77bcf86cd799439011 missing', 'Document <id> missing'],
    ["Cannot find module 'left-pad'", 'Cannot find module <str>'],
    ['Unexpected token "<" in JSON', 'Unexpected token <str> in JSON'],
    ['Invalid date 2026-12-06T10:15:30Z', 'Invalid date <date>'],
    ['Expected -1 to be 2', 'Expected <num> to be <num>'],
    ['  spaced \n\t out  ', 'spaced out'],
    ['HTTP2 stream error', 'HTTP2 stream error'],
    ['utf8 decode failed', 'utf8 decode failed'],
  ])('%s', (input, expected) => {
    expect(normalizeMessage(input)).toBe(expected);
  });

  it('groups messages that differ only in variable parts', () => {
    expect(normalizeMessage('Rate limit for user 1 exceeded (retry in 30 s)')).toBe(
      normalizeMessage('Rate limit for user 9876 exceeded (retry in 5 s)'),
    );
  });

  it('is idempotent and never throws', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), (s) => {
        const once = normalizeMessage(s);
        expect(normalizeMessage(once)).toBe(once);
      }),
    );
  });

  it('bounds the cost of huge messages', () => {
    const start = performance.now();
    normalizeMessage(`"${'a'.repeat(1_000_000)}`);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
