import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { computeFingerprint } from '@faro/grouping';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MemoryRateLimiter, ProjectCache, type EventJobPayload } from '../src/ingest/index.js';
import { createProject } from '../src/projects.js';
import { PgQueue, startConsumer, type Job } from '../src/queue/index.js';
import { EventProcessor } from '../src/worker/index.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

let seq = 0;
const stack = (line: number) => [
  { file: '/srv/app/src/users.ts', function: 'getUser', line, column: 3 },
  { file: '/srv/app/node_modules/fastify/lib/route.js', function: 'handle', line: 10, column: 1 },
];
const makeEvent = (over: Record<string, unknown> = {}) => ({
  v: 1 as const,
  eventId: randomUUID(),
  timestamp: '2026-12-06T10:15:00.000Z',
  platform: 'node' as const,
  level: 'error' as const,
  release: 'api@1.0.0',
  environment: 'production',
  exception: { type: 'TypeError', message: 'x is undefined', stack: stack(42) },
  tags: { region: 'cl' },
  context: { runtime: { name: 'node', version: '22.12.0' } },
  sdk: { name: 'test', version: '0' },
  ...over,
});
type TestEvent = ReturnType<typeof makeEvent>;

describe.skipIf(!hasTestDb)('EventProcessor', () => {
  let t: TestDatabase;
  let project: { id: string; publicKey: string };
  let processor: EventProcessor;
  const receivedAt = '2026-12-06T10:15:01.000Z';

  const job = (event: TestEvent, projectId = project.id): Job => {
    seq++;
    const payload: EventJobPayload = { projectId, receivedAt, event: event };
    return {
      id: String(seq),
      kind: 'event.process',
      payload,
      attempts: 1,
      maxAttempts: 5,
      lease: `${seq}:1`,
    };
  };
  const issues = () =>
    t.db.selectFrom('issues').selectAll().where('project_id', '=', project.id).execute();
  const eventsCount = async () =>
    Number(
      (
        await sql<{
          n: string;
        }>`SELECT count(*)::text AS n FROM events WHERE project_id = ${project.id}`.execute(t.db)
      ).rows[0]?.n,
    );

  beforeAll(async () => {
    t = await createTestDatabase();
    processor = new EventProcessor(t.db, new ProjectCache(t.db, 0, 0));
  });
  afterAll(async () => {
    await t.drop();
  });
  beforeEach(async () => {
    project = await createProject(t.db, {
      slug: `p-${randomUUID().slice(0, 8)}`,
      name: 'P',
      settings: { roots: ['/srv/app'] },
    });
  });

  it('creates an issue, stores the event, counters and tags', async () => {
    const e = makeEvent();
    const out = await processor.process([job(e)]);
    expect(out.failures.size).toBe(0);
    expect(out.processed).toMatchObject([{ eventId: e.eventId, newIssue: true }]);

    const [issue] = await issues();
    const fp = computeFingerprint(e, { roots: ['/srv/app'] });
    expect(issue).toMatchObject({
      fingerprint: fp.hash,
      fingerprint_input: fp.input,
      fingerprint_version: 1,
      type: 'TypeError',
      title: 'TypeError: x is undefined',
      culprit: 'getUser (src/users.ts)',
      level: 'error',
      status: 'unresolved',
      event_count: '1',
      first_release: 'api@1.0.0',
      last_release: 'api@1.0.0',
    });
    expect(await eventsCount()).toBe(1);

    const counts = await t.db
      .selectFrom('issue_counts_hourly')
      .selectAll()
      .where('issue_id', '=', issue!.id)
      .execute();
    expect(counts.map((c) => [c.hour.toISOString(), c.count])).toEqual([
      ['2026-12-06T10:00:00.000Z', 1],
    ]);

    const tags = await t.db
      .selectFrom('issue_tag_values')
      .select(['key', 'value', 'count'])
      .where('issue_id', '=', issue!.id)
      .orderBy('key')
      .execute();
    expect(tags).toEqual([
      { key: 'environment', value: 'production', count: '1' },
      { key: 'level', value: 'error', count: '1' },
      { key: 'region', value: 'cl', count: '1' },
      { key: 'release', value: 'api@1.0.0', count: '1' },
      { key: 'runtime', value: 'node 22.12.0', count: '1' },
    ]);
  });

  it('groups events of the same bug and aggregates counts within a batch', async () => {
    const a = makeEvent({ timestamp: '2026-12-06T09:00:00.000Z' });
    const b = makeEvent({
      exception: { type: 'TypeError', message: 'x is undefined', stack: stack(50) },
      release: 'api@1.1.0',
    });
    const c = makeEvent({ exception: { type: 'RangeError', message: 'bad', stack: stack(42) } });
    await processor.process([job(a), job(b), job(c)]);
    const list = await issues();
    expect(list).toHaveLength(2);
    const te = list.find((i) => i.type === 'TypeError')!;
    expect(te.event_count).toBe('2');
    expect(te.first_seen.toISOString()).toBe('2026-12-06T09:00:00.000Z');
    expect(te.last_release).toBe('api@1.1.0');
  });

  it('is idempotent: duplicate eventIds across and within batches are stored once', async () => {
    const e = makeEvent();
    await processor.process([job(e)]);
    const again = await processor.process([job(e), job({ ...e }), job(makeEvent())]);
    expect(again.duplicates).toHaveLength(2);
    const [issue] = await issues();
    expect(issue?.event_count).toBe('2');
    expect(await eventsCount()).toBe(2);
  });

  it('is race-free: parallel workers on one fingerprint give one issue and exact counts', async () => {
    const unique = Array.from({ length: 160 }, () => makeEvent());
    const withRetries = [...unique, ...unique.slice(0, 40)]; // 40 redeliveries
    const workers = Array.from(
      { length: 8 },
      () => new EventProcessor(t.db, new ProjectCache(t.db, 0, 0)),
    );
    const batches = workers.map((_, w) =>
      withRetries.filter((_, i) => i % workers.length === w).map((e) => job(e)),
    );
    const outs = await Promise.all(workers.map((w, i) => w.process(batches[i]!)));
    expect(outs.flatMap((o) => [...o.failures.values()])).toEqual([]);

    const list = await issues();
    expect(list).toHaveLength(1);
    expect(list[0]?.event_count).toBe('160');
    expect(await eventsCount()).toBe(160);
    const sum = await t.db
      .selectFrom('issue_counts_hourly')
      .select(sql<string>`sum(count)::text`.as('n'))
      .where('issue_id', '=', list[0]!.id)
      .executeTakeFirst();
    expect(sum?.n).toBe('160');
  });

  it('routes merged fingerprints to the target issue', async () => {
    await processor.process([job(makeEvent())]);
    const [target] = await issues();
    const other = makeEvent({ exception: { type: 'SyntaxError', message: 'other', stack: [] } });
    const fp = computeFingerprint(other, { roots: ['/srv/app'] });
    await t.db
      .insertInto('issue_fingerprints')
      .values({ project_id: project.id, fingerprint: fp.hash, issue_id: target!.id })
      .execute();
    await processor.process([job(other)]);
    const list = await issues();
    expect(list).toHaveLength(1);
    expect(list[0]?.event_count).toBe('2');
  });

  it('isolates a poison job and still processes the rest of the batch', async () => {
    const good = [makeEvent(), makeEvent()];
    // Own issue + invalid level → the issue insert violates a check constraint.
    const poison = makeEvent({
      level: 'debug',
      exception: { type: 'Poison', message: 'p', stack: [] },
    });
    const out = await processor.process([job(good[0]!), job(poison), job(good[1]!)]);
    expect(out.failures.size).toBe(1);
    expect(out.processed).toHaveLength(2);
    expect(await eventsCount()).toBe(2);
  });

  it('drops jobs for deleted projects and malformed payloads instead of retrying', async () => {
    const out = await processor.process([
      job(makeEvent(), '987654321'),
      {
        id: 'x',
        kind: 'event.process',
        payload: { nope: true },
        attempts: 1,
        maxAttempts: 5,
        lease: 'x:1',
      },
    ]);
    expect(out.dropped).toHaveLength(2);
    expect(out.failures.size).toBe(0);
  });

  it('clamps client timestamps far in the future to the receive time', async () => {
    await processor.process([job(makeEvent({ timestamp: '2099-01-01T00:00:00.000Z' }))]);
    const [issue] = await issues();
    expect(issue?.last_seen.toISOString()).toBe(receivedAt);
  });

  it('end to end: HTTP ingest → queue → worker → issue', async () => {
    const queue = new PgQueue(t.db, { name: `e2e-${randomUUID().slice(0, 6)}`, listenUrl: t.url });
    const projects = new ProjectCache(t.db, 0, 0);
    const app = buildApp({
      config: loadConfig({ FARO_DATABASE_URL: t.url, FARO_LOG_LEVEL: 'silent' }),
      db: t.db,
      queue,
      projects,
      rateLimiter: new MemoryRateLimiter(),
    });
    const consumer = startConsumer({
      queue,
      consumerId: 'e2e',
      idleWaitMs: 100,
      batchHandler: new EventProcessor(t.db, projects).handleBatch,
    });
    try {
      const e = makeEvent({ timestamp: new Date().toISOString() });
      const r = await app.inject({
        method: 'POST',
        url: `/api/${project.id}/events`,
        headers: { 'x-faro-key': project.publicKey, 'content-type': 'application/json' },
        payload: JSON.stringify([e, e]),
      });
      expect(r.statusCode).toBe(202);
      const deadline = Date.now() + 5_000;
      while ((await queue.stats()).depth > 0 && Date.now() < deadline) await sleep(25);
      const list = await issues();
      expect(list).toHaveLength(1);
      expect(list[0]?.event_count).toBe('1'); // the duplicate in the batch was deduped
    } finally {
      await consumer.stop();
      await queue.close();
      await app.close();
    }
  });
});
