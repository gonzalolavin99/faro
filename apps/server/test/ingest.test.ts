import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MemoryRateLimiter, ProjectCache } from '../src/ingest/index.js';
import { createProject } from '../src/projects.js';
import { PgQueue } from '../src/queue/index.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

const event = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  eventId: randomUUID(),
  timestamp: new Date().toISOString(),
  platform: 'browser',
  level: 'error',
  exception: { type: 'TypeError', message: 'x is undefined', stack: [] },
  sdk: { name: 'test', version: '0' },
  ...overrides,
});

describe.skipIf(!hasTestDb)('POST /api/:projectId/events', () => {
  let t: TestDatabase;
  let app: FastifyInstance;
  let queue: PgQueue;
  let projects: ProjectCache;
  let project: { id: string; publicKey: string };
  let clock = 0;

  const build = (env: Record<string, string> = {}) => {
    projects = new ProjectCache(t.db, 0, 0);
    return buildApp({
      config: loadConfig({ FARO_DATABASE_URL: t.url, FARO_LOG_LEVEL: 'silent', ...env }),
      db: t.db,
      queue,
      projects,
      rateLimiter: new MemoryRateLimiter(() => clock),
    });
  };

  const post = (
    body: unknown,
    opts: {
      headers?: Record<string, string>;
      key?: string | null;
      projectId?: string;
      raw?: Buffer;
    } = {},
  ) =>
    app.inject({
      method: 'POST',
      url: `/api/${opts.projectId ?? project.id}/events`,
      headers: {
        'content-type': 'application/json',
        ...(opts.key === null ? {} : { 'x-faro-key': opts.key ?? project.publicKey }),
        ...opts.headers,
      },
      payload: opts.raw ?? JSON.stringify(body),
    });

  const jobs = () => t.db.selectFrom('jobs').selectAll().where('queue', '=', 'events').execute();

  beforeAll(async () => {
    t = await createTestDatabase();
    queue = new PgQueue(t.db, { name: 'events' });
    project = await createProject(t.db, {
      slug: 'shop',
      name: 'Shop',
      settings: { allowedOrigins: ['https://shop.example'] },
    });
    app = build();
  });
  afterAll(async () => {
    await app.close();
    await t.drop();
  });
  beforeEach(async () => {
    await t.db.deleteFrom('jobs').execute();
    clock += 3_600_000; // full rate-limit refill between tests
  });

  it('accepts one event, scrubs it and enqueues a job', async () => {
    const e = event({ extra: { password: 'hunter2' } });
    const r = await post(e);
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual({ accepted: [e.eventId], sampledOut: 0, rejected: [] });
    const [job] = await jobs();
    expect(job?.kind).toBe('event.process');
    expect(job?.payload).toMatchObject({
      projectId: project.id,
      event: { eventId: e.eventId, extra: { password: '[redacted]' } },
    });
  });

  it('accepts a batch, gzip-encoded', async () => {
    const batch = [event(), event(), event()];
    const r = await post(null, {
      raw: gzipSync(JSON.stringify(batch)),
      headers: { 'content-encoding': 'gzip' },
    });
    expect(r.statusCode).toBe(202);
    expect(await jobs()).toHaveLength(3);
  });

  it('accepts text/plain bodies and ?key= (sendBeacon)', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/${project.id}/events?key=${project.publicKey}`,
      headers: { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://shop.example' },
      payload: JSON.stringify(event()),
    });
    expect(r.statusCode).toBe(202);
  });

  it('rejects missing, unknown and other-project keys', async () => {
    expect((await post(event(), { key: null })).json()).toMatchObject({
      error: { code: 'missing_key' },
    });
    expect((await post(event(), { key: 'fpk_nope' })).statusCode).toBe(401);
    const other = await createProject(t.db, { slug: 'other', name: 'Other' });
    const r = await post(event(), { key: other.publicKey });
    expect(r.statusCode).toBe(401);
    expect(await jobs()).toHaveLength(0);
  });

  it('rejects revoked keys', async () => {
    const p = await createProject(t.db, { slug: 'revoked', name: 'R' });
    await t.db
      .updateTable('project_keys')
      .set({ revoked_at: new Date() })
      .where('public_key', '=', p.publicKey)
      .execute();
    expect((await post(event(), { projectId: p.id, key: p.publicKey })).statusCode).toBe(401);
  });

  it('answers 404 for unknown or malformed project ids', async () => {
    expect((await post(event(), { projectId: '999999' })).statusCode).toBe(404);
    expect((await post(event(), { projectId: 'abc' })).statusCode).toBe(404);
  });

  it('enforces allowed origins and sets CORS headers', async () => {
    const ok = await post(event(), { headers: { origin: 'https://shop.example' } });
    expect(ok.statusCode).toBe(202);
    expect(ok.headers['access-control-allow-origin']).toBe('https://shop.example');
    const bad = await post(event(), { headers: { origin: 'https://evil.example' } });
    expect(bad.statusCode).toBe(403);
    expect(bad.json()).toMatchObject({ error: { code: 'origin_not_allowed' } });
  });

  it('answers CORS preflight', async () => {
    const r = await app.inject({
      method: 'OPTIONS',
      url: `/api/${project.id}/events`,
      headers: { origin: 'https://shop.example', 'access-control-request-method': 'POST' },
    });
    expect(r.statusCode).toBe(204);
    expect(r.headers['access-control-allow-headers']).toContain('x-faro-key');
    const denied = await app.inject({
      method: 'OPTIONS',
      url: `/api/${project.id}/events`,
      headers: { origin: 'https://evil.example' },
    });
    expect(denied.statusCode).toBe(403);
  });

  it('returns readable schema errors and keeps valid events of a mixed batch', async () => {
    const good = event();
    const r = await post([good, { v: 1, nope: true }]);
    expect(r.statusCode).toBe(202);
    const body = r.json<{ accepted: string[]; rejected: { index: number; errors: string[] }[] }>();
    expect(body.accepted).toEqual([good.eventId]);
    expect(body.rejected[0]?.index).toBe(1);
    expect(body.rejected[0]?.errors.length).toBeGreaterThan(0);

    const bad = await post({ v: 1 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: { code: 'invalid_event' } });
  });

  it('rejects malformed bodies', async () => {
    expect((await post(null, { raw: Buffer.from('{not json') })).json()).toMatchObject({
      error: { code: 'invalid_json' },
    });
    expect(
      (await post(null, { raw: Buffer.from('xx'), headers: { 'content-encoding': 'gzip' } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await post(null, { raw: Buffer.from('{}'), headers: { 'content-encoding': 'br' } }))
        .statusCode,
    ).toBe(415);
    expect((await post([])).statusCode).toBe(400);
    expect((await post(Array.from({ length: 11 }, () => event()))).json()).toMatchObject({
      error: { code: 'too_many_events' },
    });
  });

  it('enforces size limits: compressed body, decompressed body and single event', async () => {
    const huge = Buffer.alloc(1_100_000, 'a');
    expect((await post(null, { raw: huge })).statusCode).toBe(413);

    const bomb = gzipSync(Buffer.alloc(5_000_000, ' '));
    expect(bomb.length).toBeLessThan(1_000_000);
    const r = await post(null, { raw: bomb, headers: { 'content-encoding': 'gzip' } });
    expect(r.statusCode).toBe(413);

    const big = event({ extra: { blob: 'x'.repeat(250_000) } });
    const one = await post(big);
    expect(one.statusCode).toBe(413);
    expect(one.json()).toMatchObject({ error: { code: 'event_too_large' } });
  });

  it('is idempotent at the HTTP layer: retries are accepted again (dedupe happens in the worker)', async () => {
    const e = event();
    expect((await post(e)).statusCode).toBe(202);
    expect((await post(e)).statusCode).toBe(202);
  });

  it('rate limits per project with Retry-After', async () => {
    const p = await createProject(t.db, {
      slug: 'limited',
      name: 'L',
      settings: { rateLimitPerMinute: 3 },
    });
    const send = (n: number) =>
      post(
        Array.from({ length: n }, () => event()),
        { projectId: p.id, key: p.publicKey },
      );
    expect((await send(3)).statusCode).toBe(202);
    const r = await send(1);
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    clock += 60_000;
    expect((await send(1)).statusCode).toBe(202);
  });

  it('samples deterministically and reports sampled-out events', async () => {
    const p = await createProject(t.db, {
      slug: 'sampled',
      name: 'S',
      settings: { sampleRate: 0 },
    });
    const r = await post([event(), event()], { projectId: p.id, key: p.publicKey });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ sampledOut: 2 });
    expect(await jobs()).toHaveLength(0);
  });

  it('applies backpressure with 503 when the queue is too deep', async () => {
    const small = build({ FARO_QUEUE_MAX_DEPTH: '2' });
    await queue.enqueue([
      { kind: 'x', payload: 1 },
      { kind: 'x', payload: 2 },
    ]);
    const r = await small.inject({
      method: 'POST',
      url: `/api/${project.id}/events`,
      headers: { 'x-faro-key': project.publicKey, 'content-type': 'application/json' },
      payload: JSON.stringify(event()),
    });
    expect(r.statusCode).toBe(503);
    expect(r.headers['retry-after']).toBe('5');
    await small.close();
  });

  it('never stores or logs the client IP', async () => {
    const r = await post(event(), { headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(r.statusCode).toBe(202);
    expect(JSON.stringify(await jobs())).not.toContain('203.0.113.9');
  });
});
