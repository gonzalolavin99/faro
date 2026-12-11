import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FaroEvent } from '@faro/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { verifySignature } from '../src/alerts/deliver.js';
import { AlertSender } from '../src/alerts/sender.js';
import type { AlertConfig } from '../src/config.js';
import type { AlertConditions } from '../src/db/schema.js';
import { ProjectCache } from '../src/ingest/index.js';
import { createProject } from '../src/projects.js';
import type { Job } from '../src/queue/index.js';
import { EventProcessor } from '../src/worker/index.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

// A fake clock: event receive times drive the worker, `clock` drives the sender.
const T0 = Date.parse('2026-12-10T12:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000);
let seq = 0;

describe.skipIf(!hasTestDb)('alerts: outbox and sender (FA-20)', () => {
  let t: TestDatabase;
  let projectId: string;
  let processor: EventProcessor;

  const event = (o: {
    fn?: string;
    level?: FaroEvent['level'];
    env?: string;
    release?: string;
    occurred: number;
  }): FaroEvent => ({
    v: 1,
    eventId: randomUUID(),
    timestamp: at(o.occurred).toISOString(),
    platform: 'node',
    level: o.level ?? 'error',
    ...(o.env ? { environment: o.env } : {}),
    ...(o.release ? { release: o.release } : {}),
    exception: {
      type: 'TypeError',
      message: 'boom',
      stack: [
        { file: '/srv/app/src/a.ts', function: o.fn ?? 'f', line: 1, column: 1, inApp: true },
      ],
    },
    sdk: { name: 'test', version: '0' },
  });
  const jobFor = (e: FaroEvent, receivedMin: number): Job => {
    seq++;
    return {
      id: String(seq),
      kind: 'event.process',
      payload: { projectId, receivedAt: at(receivedMin).toISOString(), event: e },
      attempts: 1,
      maxAttempts: 5,
      lease: `${String(seq)}:1`,
    };
  };
  const send = async (
    items: {
      fn?: string;
      level?: FaroEvent['level'];
      env?: string;
      release?: string;
      at: number;
    }[],
    p = processor,
  ) => {
    const out = await p.process(items.map((i) => jobFor(event({ ...i, occurred: i.at }), i.at)));
    expect([...out.failures.values()]).toEqual([]);
    return out;
  };
  const rule = async (
    trigger: 'new_issue' | 'regression' | 'spike',
    conditions: AlertConditions = {},
    o: { throttle?: number; action?: object; enabled?: boolean } = {},
  ) =>
    (
      await t.db
        .insertInto('alert_rules')
        .values({
          project_id: projectId,
          name: `${trigger} rule`,
          trigger,
          conditions: JSON.stringify(conditions),
          action: JSON.stringify(o.action ?? { type: 'file', file: 'alerts.jsonl' }),
          secret: 'whsec_test',
          throttle_minutes: o.throttle ?? 60,
          enabled: o.enabled ?? true,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const outbox = () =>
    t.db
      .selectFrom('alert_outbox')
      .selectAll()
      .where('project_id', '=', projectId)
      .orderBy('id')
      .execute();

  beforeAll(async () => {
    t = await createTestDatabase();
    processor = new EventProcessor(t.db, new ProjectCache(t.db, 0, 0));
  });
  afterAll(async () => {
    await t.drop();
  });
  beforeEach(async () => {
    projectId = (await createProject(t.db, { slug: `p-${randomUUID().slice(0, 8)}`, name: 'Shop' }))
      .id;
  });

  describe('worker → outbox', () => {
    it('no rules: nothing is queued', async () => {
      expect((await send([{ at: 0 }])).alerts).toBe(0);
      expect(await outbox()).toEqual([]);
    });

    it('new issue: one alert with an issue snapshot, in the batch transaction', async () => {
      const ruleId = await rule('new_issue');
      let kicked = 0;
      processor.onAlertsQueued = () => kicked++;
      try {
        const out = await send([{ at: 1, env: 'prod', release: 'app@1' }, { at: 2 }]);
        expect(out.alerts).toBe(1);
        expect(kicked).toBe(1);
      } finally {
        processor.onAlertsQueued = undefined;
      }
      const [row] = await outbox();
      expect(row).toMatchObject({
        rule_id: ruleId,
        kind: 'new_issue',
        state: 'pending',
        attempts: 0,
      });
      expect(row!.payload).toMatchObject({
        kind: 'new_issue',
        triggeredAt: at(1).toISOString(),
        project: { id: projectId, name: 'Shop' },
        rule: { id: ruleId, name: 'new_issue rule' },
        issue: { title: 'TypeError: boom', level: 'error', eventCount: 2, status: 'unresolved' },
        event: { level: 'error', environment: 'prod', release: 'app@1' },
      });
      // More events of the same issue: not new any more.
      expect((await send([{ at: 3 }])).alerts).toBe(0);
    });

    it('filters by environment and minimum level; disabled rules never fire', async () => {
      await rule('new_issue', { environment: 'prod', minLevel: 'error' });
      await rule('new_issue', {}, { enabled: false });
      await send([{ fn: 'a', env: 'staging', at: 0 }]);
      await send([{ fn: 'b', env: 'prod', level: 'warning', at: 0 }]);
      expect(await outbox()).toEqual([]);
      await send([{ fn: 'c', env: 'prod', level: 'fatal', at: 0 }]);
      expect(await outbox()).toHaveLength(1);
    });

    it('a redelivered event (duplicate) does not alert twice', async () => {
      await rule('new_issue');
      const e = event({ occurred: 0 });
      await processor.process([jobFor(e, 0)]);
      await processor.process([jobFor(e, 0)]);
      expect(await outbox()).toHaveLength(1);
    });

    it('parallel workers creating the same issue: exactly one alert', async () => {
      await rule('new_issue');
      const workers = Array.from(
        { length: 6 },
        () => new EventProcessor(t.db, new ProjectCache(t.db, 0, 0)),
      );
      await Promise.all(workers.map((w, i) => send([{ at: i }, { at: i + 0.5 }], w)));
      expect(await outbox()).toHaveLength(1);
    });

    it('regression: alerts when a resolved issue comes back, throttled per rule and issue', async () => {
      await rule('regression', {}, { throttle: 60 });
      await send([{ at: 0 }]);
      const resolve = (min: number) =>
        t.db
          .updateTable('issues')
          .set({ status: 'resolved', resolved_at: at(min) })
          .where('project_id', '=', projectId)
          .execute();
      await resolve(5);
      expect((await send([{ at: 10, release: 'app@2' }])).alerts).toBe(1);
      await resolve(15);
      expect((await send([{ at: 20 }])).alerts).toBe(0); // regressed again within 60 min: throttled
      expect(
        (
          await t.db
            .selectFrom('issues')
            .select('status')
            .where('project_id', '=', projectId)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe('unresolved');
      await resolve(75);
      expect((await send([{ at: 80 }])).alerts).toBe(1); // window over
      const rows = await outbox();
      expect(rows.map((r) => [r.kind, r.next_attempt_at.toISOString()])).toEqual([
        ['regression', at(10).toISOString()],
        ['regression', at(80).toISOString()],
      ]);
      expect(rows[0]!.payload).toMatchObject({ event: { release: 'app@2' } });
    });

    it('spike: ≥ count in the window and ≥ factor × the usual rate, then throttled', async () => {
      await rule('spike', { spike: { count: 5, windowMinutes: 10, factor: 3 } }, { throttle: 30 });
      // Background: 4 events over the previous hours (well below the factor).
      await send([{ at: -300 }, { at: -200 }, { at: -100 }, { at: -50 }]);
      expect(await outbox()).toEqual([]);
      // 4 events in 10 minutes: below the absolute count.
      expect((await send([{ at: 0 }, { at: 1 }, { at: 2 }, { at: 3 }])).alerts).toBe(0);
      // The 5th within the window → spike.
      const out = await send([{ at: 4 }]);
      expect(out.alerts).toBe(1);
      expect((await outbox())[0]!.payload).toMatchObject({
        kind: 'spike',
        spike: { count: 5, windowMinutes: 10 },
      });
      // Still spiking: throttled for 30 minutes.
      expect((await send([{ at: 5 }, { at: 6 }, { at: 7 }])).alerts).toBe(0);
      // A new burst after the throttle window.
      expect((await send(Array.from({ length: 6 }, (_, i) => ({ at: 40 + i })))).alerts).toBe(1);
    });

    it('spike: a steady busy issue does not alert', async () => {
      // ~4 per hour for the past 20 hours (before the rule existed).
      for (let h = -20; h < 0; h++) await send([0, 15, 30, 45].map((m) => ({ at: h * 60 + m })));
      await rule('spike', { spike: { count: 3, windowMinutes: 60, factor: 3 } });
      // 5 events in the last hour vs a usual ~3.3 per hour: not 3× the usual rate.
      expect((await send([{ at: 1 }, { at: 2 }])).alerts).toBe(0);
      expect(await outbox()).toEqual([]);
    });

    it('spike: the environment filter counts only that environment', async () => {
      await rule('spike', {
        environment: 'prod',
        spike: { count: 3, windowMinutes: 10, factor: 1 },
      });
      expect(
        (
          await send([
            { env: 'staging', at: 0 },
            { env: 'staging', at: 1 },
            { env: 'prod', at: 2 },
          ])
        ).alerts,
      ).toBe(0);
      expect(
        (
          await send([
            { env: 'prod', at: 3 },
            { env: 'prod', at: 4 },
          ])
        ).alerts,
      ).toBe(1);
    });
  });

  describe('sender', () => {
    let server: Server;
    let base: string;
    let status = 200;
    const hits: { req: IncomingMessage; body: string }[] = [];
    let dir: string;
    let clock = T0;
    const config = (o: Partial<AlertConfig> = {}): AlertConfig => ({
      fileDir: dir,
      allowPrivate: false,
      allowedHosts: ['127.0.0.1'],
      timeoutMs: 2000,
      pollMs: 60_000,
      maxAttempts: 3,
      ...o,
    });
    const sender = (o: Partial<AlertConfig> = {}) =>
      new AlertSender(t.db, {
        config: config(o),
        publicUrl: 'https://faro.example/',
        now: () => new Date(clock),
      });

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'faro-alerts-'));
      server = createServer((req, res) => {
        let body = '';
        req.on('data', (c: Buffer) => (body += c.toString()));
        req.on('end', () => {
          hits.push({ req, body });
          res.writeHead(status).end();
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    });
    afterAll(async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    });
    beforeEach(async () => {
      // Deliveries left by other tests would be drained too.
      await t.db.deleteFrom('alert_outbox').execute();
      clock = T0 + 3_600_000;
      status = 200;
      hits.length = 0;
    });

    it('signs and delivers webhooks, then marks them sent', async () => {
      await rule('new_issue', {}, { action: { type: 'webhook', url: `${base}/hook` } });
      await send([{ at: 0 }]);
      expect(await sender().drain()).toBe(1);
      expect(hits).toHaveLength(1);
      const { req, body } = hits[0]!;
      const [row] = await outbox();
      expect(req.headers['x-faro-delivery']).toBe(row!.id);
      expect(req.headers['x-faro-event']).toBe('new_issue');
      expect(
        verifySignature('whsec_test', String(req.headers['x-faro-signature']), body, clock / 1000),
      ).toBe(true);
      const payload = JSON.parse(body) as { id: string; url: string; issue: { id: string } };
      expect(payload.id).toBe(row!.id);
      expect(payload.url).toBe(`https://faro.example/issues/${payload.issue.id}`);
      expect(row).toMatchObject({ state: 'sent', attempts: 1, last_error: null });
      expect(await sender().drain()).toBe(0); // nothing left
    });

    it('retries failures with backoff and gives up after maxAttempts', async () => {
      await rule('new_issue', {}, { action: { type: 'webhook', url: `${base}/hook` } });
      await send([{ at: 0 }]);
      status = 503;
      const s = sender();
      await s.drain();
      let [row] = await outbox();
      expect(row).toMatchObject({ state: 'pending', attempts: 1, last_error: 'HTTP 503' });
      expect(row!.next_attempt_at.getTime()).toBe(clock + 30_000);
      expect(await s.drain()).toBe(0); // not due yet
      clock += 30_000;
      await s.drain();
      clock += 60_000;
      await s.drain();
      [row] = await outbox();
      expect(row).toMatchObject({ state: 'failed', attempts: 3 });
      expect(hits).toHaveLength(3);
      clock += 3_600_000;
      expect(await s.drain()).toBe(0);
    });

    it('a blocked webhook target is an error, not a request', async () => {
      await rule('new_issue', {}, { action: { type: 'webhook', url: `${base}/hook` } });
      await send([{ at: 0 }]);
      await sender({ allowedHosts: [] }).drain();
      expect((await outbox())[0]!.last_error).toMatch(/^blocked: 127\.0\.0\.1/);
      expect(hits).toHaveLength(0);
    });

    it('writes file-sink alerts as JSON lines; fails clearly when sinks are disabled', async () => {
      await rule('new_issue');
      await send([{ fn: 'one', at: 0 }]);
      await sender({ fileDir: undefined }).drain();
      expect((await outbox())[0]!.last_error).toMatch(/FARO_ALERT_FILE_DIR/);
      clock += 30_000;
      await sender().drain();
      const lines = readFileSync(join(dir, 'alerts.jsonl'), 'utf8').trim().split('\n');
      const last = JSON.parse(lines.at(-1)!) as { kind: string; project: { id: string } };
      expect(last).toMatchObject({ kind: 'new_issue', project: { id: projectId } });
      expect((await outbox())[0]!.state).toBe('sent');
    });

    it('concurrent senders deliver each alert once (SKIP LOCKED)', async () => {
      await rule('new_issue', {}, { action: { type: 'webhook', url: `${base}/hook` } });
      await send(Array.from({ length: 12 }, (_, i) => ({ fn: `f${String(i)}`, at: i })));
      const counts = await Promise.all(Array.from({ length: 4 }, () => sender().drain()));
      expect(counts.reduce((a, b) => a + b, 0)).toBe(12);
      expect(new Set(hits.map((h) => h.req.headers['x-faro-delivery'])).size).toBe(12);
      expect(hits).toHaveLength(12);
    });

    it('start/kick/stop: the loop delivers without waiting for the poll interval', async () => {
      await rule('new_issue', {}, { action: { type: 'webhook', url: `${base}/hook` } });
      await send([{ at: 0 }]);
      const s = new AlertSender(t.db, { config: config(), publicUrl: undefined }).start();
      try {
        for (let i = 0; i < 100 && hits.length === 0; i++)
          await new Promise((r) => setTimeout(r, 20));
        expect(hits).toHaveLength(1);
        s.kick();
      } finally {
        await s.stop();
      }
    });

    it('deleting a rule drops its pending deliveries', async () => {
      const ruleId = await rule('new_issue');
      await send([{ at: 0 }]);
      await t.db.deleteFrom('alert_rules').where('id', '=', ruleId).execute();
      expect(await outbox()).toEqual([]);
    });
  });
});
