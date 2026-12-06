import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { REDACTED, createScrubber, scrub } from '@faro/protocol';
import { baseEvent } from './helpers.js';

describe('scrub', () => {
  it('redacts sensitive keys in extra, recursively and case-insensitively', () => {
    const e = scrub(
      baseEvent({
        extra: { Password: 'hunter2', nested: { apiKey: 'k', list: [{ SESSION_ID: 's' }] }, ok: 1 },
      }),
    );
    expect(e.extra).toEqual({
      Password: REDACTED,
      nested: { apiKey: REDACTED, list: [{ SESSION_ID: REDACTED }] },
      ok: 1,
    });
  });

  it('redacts sensitive tags and breadcrumb data', () => {
    const e = scrub(
      baseEvent({
        tags: { auth_token: 'abc', region: 'cl' },
        breadcrumbs: [
          {
            timestamp: '2026-12-06T10:00:00Z',
            category: 'http',
            data: { cookie: 'c', status: 200 },
          },
        ],
      }),
    );
    expect(e.tags).toEqual({ auth_token: REDACTED, region: 'cl' });
    expect(e.breadcrumbs?.[0]?.data).toEqual({ cookie: REDACTED, status: 200 });
  });

  it('redacts sensitive query parameters in URLs and keeps the rest', () => {
    const e = scrub(
      baseEvent({ context: { url: 'https://a.example/cb?code=1&access_token=xyz&page=2#top' } }),
    );
    expect(e.context?.url).toBe(`https://a.example/cb?code=1&access_token=${REDACTED}&page=2#top`);
  });

  it('masks emails and bearer tokens inside messages', () => {
    const e = scrub(
      baseEvent({
        exception: {
          type: 'Error',
          message: 'User jane.doe@example.com sent Authorization: Bearer abcdefghijklmnop1234',
          stack: [],
        },
      }),
    );
    expect(e.exception?.message).toBe(`User [email] sent Authorization: Bearer ${REDACTED}`);
  });

  it('does not redact ordinary words that look like schemes', () => {
    expect(createScrubber().string('Token expired for user 42')).toBe('Token expired for user 42');
  });

  it('scrubs the whole cause chain', () => {
    const e = scrub(
      baseEvent({
        exception: {
          type: 'Error',
          message: 'outer',
          stack: [],
          cause: { type: 'Error', message: 'inner a@b.cl', stack: [] },
        },
      }),
    );
    expect(e.exception?.cause?.message).toBe('inner [email]');
  });

  it('supports custom and extra key lists', () => {
    expect(createScrubber({ keys: ['foo'] }).value({ foo: 1, password: 2 })).toEqual({
      foo: REDACTED,
      password: 2,
    });
    expect(createScrubber({ extraKeys: ['foo'] }).value({ foo: 1, password: 2 })).toEqual({
      foo: REDACTED,
      password: REDACTED,
    });
  });

  it('does not mutate its input', () => {
    const input = baseEvent({ extra: { password: 'p' } });
    const copy = structuredClone(input);
    scrub(input);
    expect(input).toEqual(copy);
  });

  it('never leaks a seeded secret value under a sensitive key (property)', () => {
    const secret = 'S3CR3T-VALUE-should-never-appear';
    const keyArb = fc.constantFrom('password', 'apiKey', 'x-auth-token', 'Cookie', 'user_email');
    const tree = fc.letrec((tie) => ({
      node: fc.oneof(
        { depthSize: 'small' },
        fc.string(),
        fc.integer(),
        fc.array(tie('node'), { maxLength: 3 }),
        fc.dictionary(fc.string({ maxLength: 8 }), tie('node'), { maxKeys: 3 }),
      ),
    })).node;
    fc.assert(
      fc.property(tree, keyArb, (noise, key) => {
        const extra = { noise, deep: { [key]: secret, more: [{ [key]: secret }] } };
        const out = scrub(baseEvent({ extra }));
        expect(JSON.stringify(out)).not.toContain(secret);
      }),
    );
  });
});
