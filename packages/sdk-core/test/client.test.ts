import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { Client, type ClientOptions, type FaroEvent } from '@faro/sdk-core';

function makeClient(options: Partial<ClientOptions> = {}) {
  const sent: FaroEvent[] = [];
  const client = new Client(
    {
      dsn: 'https://fpk_test@faro.example/1',
      release: 'web@1.0.0',
      environment: 'test',
      ...options,
    },
    {
      platform: 'node',
      sdk: { name: 'faro.test', version: '0' },
      send: () => (body) => {
        sent.push(...(JSON.parse(body) as FaroEvent[]));
        return Promise.resolve({ status: 202 });
      },
      isInApp: (f) => !f.file?.includes('node_modules'),
      context: () => ({ runtime: { name: 'node', version: '22' } }),
    },
  );
  return { client, sent };
}

describe('Client', () => {
  it('builds a complete, scrubbed event', async () => {
    const { client, sent } = makeClient();
    client.setTag('region', 'cl');
    client.setUser({ id: 'u1', email: 'x@y.z' } as { id: string });
    client.addBreadcrumb({ category: 'http', message: 'GET /api?token=abc' });
    const id = client.captureException(new Error('boom for a@b.cl'), {
      tags: { route: '/x' },
      extra: { password: 'p', ok: 1 },
      fingerprint: ['custom'],
    });
    await client.flush();
    expect(sent).toHaveLength(1);
    const e = sent[0]!;
    expect(e.eventId).toBe(id);
    expect(e).toMatchObject({
      v: 1,
      platform: 'node',
      level: 'error',
      release: 'web@1.0.0',
      environment: 'test',
      fingerprint: ['custom'],
      tags: { region: 'cl', route: '/x' },
      user: { id: 'u1' },
      extra: { password: '[redacted]', ok: 1 },
      context: { runtime: { name: 'node' } },
      sdk: { name: 'faro.test' },
    });
    expect(e.exception?.message).toBe('boom for [email]');
    expect(e.breadcrumbs?.[0]?.message).toBe('GET /api?token=[redacted]');
    expect(e.user).toEqual({ id: 'u1' }); // never the email
  });

  it('captures messages with a level', async () => {
    const { client, sent } = makeClient();
    client.captureMessage('cache warm', 'warning');
    await client.flush();
    expect(sent[0]).toMatchObject({ message: 'cache warm', level: 'warning' });
  });

  it('keeps only the newest breadcrumbs', async () => {
    const { client, sent } = makeClient({ maxBreadcrumbs: 3 });
    for (let i = 0; i < 6; i++) client.addBreadcrumb({ category: 'custom', message: String(i) });
    client.captureMessage('m');
    await client.flush();
    expect(sent[0]?.breadcrumbs?.map((b) => b.message)).toEqual(['3', '4', '5']);
  });

  it('beforeSend can edit or drop events, and its errors drop the event', async () => {
    const { client, sent } = makeClient({
      beforeSend: (e) => {
        if (e.message === 'drop') return null;
        if (e.message === 'throw') throw new Error('bug in beforeSend');
        return { ...e, tags: { edited: 'yes' } };
      },
    });
    expect(client.captureMessage('drop')).toBeUndefined();
    expect(client.captureMessage('throw')).toBeUndefined();
    client.captureMessage('keep');
    await client.flush();
    expect(sent.map((e) => [e.message, e.tags])).toEqual([['keep', { edited: 'yes' }]]);
  });

  it('samples on the client', () => {
    const { client } = makeClient({ sampleRate: 0 });
    expect(client.captureMessage('x')).toBeUndefined();
  });

  it('collapses error loops', async () => {
    const { client, sent } = makeClient();
    for (let i = 0; i < 50; i++) client.captureException(new Error('render loop'));
    await client.flush();
    expect(sent).toHaveLength(10);
    expect(client.stats().collapsed).toBe(40);
  });

  it('does not send when disabled but still returns ids', async () => {
    const { client, sent } = makeClient({ enabled: false });
    expect(client.captureMessage('x')).toMatch(/^[0-9a-f-]{36}$/);
    await client.flush();
    expect(sent).toHaveLength(0);
  });

  it('rejects an invalid DSN at construction', () => {
    expect(() => makeClient({ dsn: 'nope' })).toThrow(/faro:/);
  });

  it('never throws, whatever the app passes in (property)', () => {
    const { client } = makeClient({ debug: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fc.assert(
      fc.property(
        fc.anything({ withBigInt: true, withMap: true, withSet: true }),
        fc.anything(),
        (a, b) => {
          expect(() => client.captureException(a, b as never)).not.toThrow();
          expect(() => client.captureMessage(a as string, b as never)).not.toThrow();
          expect(() => {
            client.addBreadcrumb(a as never);
          }).not.toThrow();
          expect(() => {
            client.setTag(a as string, b as string);
          }).not.toThrow();
          expect(() => {
            client.setUser(a as never);
          }).not.toThrow();
        },
      ),
      { numRuns: 300 },
    );
    warn.mockRestore();
  });
});
