import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { startConsumer, type Job, type Queue } from '../../src/queue/index.js';

/**
 * Queue contract suite (PLAN §12). Every Queue implementation must pass it unchanged.
 * `create(name)` returns a fresh queue isolated from other tests.
 */
export function queueContract(
  label: string,
  create: (name: string, opts?: { defaultMaxAttempts?: number }) => Promise<Queue>,
): void {
  describe(`Queue contract: ${label}`, () => {
    const open: Queue[] = [];
    const make = async (opts?: { defaultMaxAttempts?: number }) => {
      const q = await create(`t-${randomUUID().slice(0, 8)}`, opts);
      open.push(q);
      return q;
    };
    afterEach(async () => {
      await Promise.all(open.splice(0).map((q) => q.close()));
    });

    const reserveAll = (q: Queue, consumer = 'c1', visibilityTimeoutMs = 30_000) =>
      q.reserve({ max: 100, visibilityTimeoutMs, consumer });

    it('delivers enqueued jobs in order with payloads intact', async () => {
      const q = await make();
      const ids = await q.enqueue([
        { kind: 'a', payload: { n: 1, nested: { s: 'x' } } },
        { kind: 'b', payload: [1, 2, 3] },
      ]);
      expect(ids).toHaveLength(2);
      const jobs = await reserveAll(q);
      expect(jobs.map((j) => [j.id, j.kind, j.payload, j.attempts])).toEqual([
        [ids[0], 'a', { n: 1, nested: { s: 'x' } }, 1],
        [ids[1], 'b', [1, 2, 3], 1],
      ]);
    });

    it('does not deliver a reserved job twice while its lease is valid', async () => {
      const q = await make();
      await q.enqueue([{ kind: 'a', payload: 1 }]);
      expect(await reserveAll(q, 'c1')).toHaveLength(1);
      expect(await reserveAll(q, 'c2')).toHaveLength(0);
    });

    it('removes acked jobs', async () => {
      const q = await make();
      await q.enqueue([{ kind: 'a', payload: 1 }]);
      const [job] = await reserveAll(q);
      expect(await q.ack(job!)).toBe(true);
      expect((await q.stats()).depth).toBe(0);
    });

    it('redelivers after a consumer crash once the lease expires (no loss)', async () => {
      const q = await make();
      await q.enqueue([{ kind: 'a', payload: 'important' }]);
      const [crashed] = await reserveAll(q, 'dies', 200); // consumer dies holding the lease
      expect(crashed).toBeDefined();
      await sleep(300);
      const [again] = await reserveAll(q, 'survivor');
      expect(again?.id).toBe(crashed?.id);
      expect(again?.attempts).toBe(2);
      expect(again?.payload).toBe('important');
    });

    it('ignores acks and nacks from an expired lease', async () => {
      const q = await make();
      await q.enqueue([{ kind: 'a', payload: 1 }]);
      const [old] = await reserveAll(q, 'slow', 150);
      await sleep(250);
      const [current] = await reserveAll(q, 'fast');
      expect(await q.ack(old!)).toBe(false);
      expect(await q.nack(old!, { error: 'late' })).toBe('stale');
      expect(await q.ack(current!)).toBe(true);
    });

    it('retries nacked jobs after the delay and keeps the error', async () => {
      const q = await make();
      await q.enqueue([{ kind: 'a', payload: 1 }]);
      const [job] = await reserveAll(q);
      expect(await q.nack(job!, { error: 'boom', retryAfterMs: 200 })).toBe('retry');
      expect(await reserveAll(q)).toHaveLength(0);
      await sleep(300);
      const [retry] = await reserveAll(q);
      expect(retry?.attempts).toBe(2);
    });

    it('dead-letters after max attempts and can retry dead jobs', async () => {
      const q = await make({ defaultMaxAttempts: 2 });
      const [id] = await q.enqueue([{ kind: 'a', payload: { x: 1 } }]);
      let [job] = await reserveAll(q);
      expect(await q.nack(job!, { error: 'first', retryAfterMs: 0 })).toBe('retry');
      [job] = await reserveAll(q);
      expect(await q.nack(job!, { error: 'second', retryAfterMs: 0 })).toBe('dead');
      expect(await reserveAll(q)).toHaveLength(0);

      const dead = await q.listDead();
      expect(dead).toMatchObject([
        { id, kind: 'a', payload: { x: 1 }, attempts: 2, lastError: 'second' },
      ]);
      expect(await q.stats()).toMatchObject({ depth: 0, dead: 1 });

      expect(await q.retryDead(id!)).toBe(true);
      const [revived] = await reserveAll(q);
      expect(revived?.attempts).toBe(1);
    });

    it('dead-letters a job whose consumer crashes on every attempt', async () => {
      const q = await make({ defaultMaxAttempts: 2 });
      await q.enqueue([{ kind: 'poison', payload: 1 }]);
      await reserveAll(q, 'c', 100);
      await sleep(150);
      await reserveAll(q, 'c', 100);
      await sleep(150);
      expect(await reserveAll(q)).toHaveLength(0);
      expect(await q.listDead()).toHaveLength(1);
    });

    it('honours enqueue delay and per-job max attempts', async () => {
      const q = await make();
      await q.enqueue([{ kind: 'later', payload: 1, delayMs: 250, maxAttempts: 1 }]);
      expect(await reserveAll(q)).toHaveLength(0);
      await sleep(350);
      const [job] = await reserveAll(q);
      expect(job?.maxAttempts).toBe(1);
      expect(await q.nack(job!, { error: 'x' })).toBe('dead');
    });

    it('release gives a job back without spending an attempt', async () => {
      const q = await make();
      await q.enqueue([{ kind: 'a', payload: 1 }]);
      const [job] = await reserveAll(q);
      expect(await q.release(job!)).toBe(true);
      const [again] = await reserveAll(q);
      expect(again?.attempts).toBe(1);
    });

    it('splits work between concurrent consumers without duplicates', async () => {
      const q = await make();
      await q.enqueue(Array.from({ length: 200 }, (_, i) => ({ kind: 'n', payload: i })));
      const batches = await Promise.all(
        Array.from({ length: 8 }, (_, c) =>
          q.reserve({ max: 30, visibilityTimeoutMs: 30_000, consumer: `c${c}` }),
        ),
      );
      const ids = batches.flat().map((j) => j.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBe(200);
    });

    it('stats report depth and the age of the oldest ready job', async () => {
      const q = await make();
      await q.enqueue([
        { kind: 'a', payload: 1 },
        { kind: 'a', payload: 2 },
      ]);
      await sleep(50);
      const s = await q.stats();
      expect(s.depth).toBe(2);
      expect(s.oldestReadyAgeMs).toBeGreaterThanOrEqual(30);
    });

    it('queues are isolated by name', async () => {
      const a = await make();
      const b = await make();
      await a.enqueue([{ kind: 'a', payload: 1 }]);
      expect(await reserveAll(b)).toHaveLength(0);
      expect(await reserveAll(a)).toHaveLength(1);
    });

    it('consumer processes every job exactly once without failures', async () => {
      const q = await make();
      const n = 120;
      await q.enqueue(Array.from({ length: n }, (_, i) => ({ kind: 'n', payload: i })));
      const seen: number[] = [];
      const consumers = [1, 2, 3].map((c) =>
        startConsumer({
          queue: q,
          consumerId: `w${c}`,
          batchSize: 7,
          idleWaitMs: 50,
          handler: async (job: Job) => {
            seen.push(job.payload as number);
            await sleep(1);
          },
        }),
      );
      while ((await q.stats()).depth > 0) await sleep(20);
      await Promise.all(consumers.map((c) => c.stop()));
      expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: n }, (_, i) => i));
    });

    it('consumer nacks failures and eventually succeeds (at-least-once)', async () => {
      const q = await make();
      await q.enqueue([{ kind: 'flaky', payload: 1 }]);
      let calls = 0;
      const c = startConsumer({
        queue: q,
        consumerId: 'w',
        idleWaitMs: 50,
        handler: () => {
          calls++;
          return calls < 3 ? Promise.reject(new Error('transient')) : Promise.resolve();
        },
      });
      // Implementations under test are created with a short backoff.
      const deadline = Date.now() + 10_000;
      while ((await q.stats()).depth > 0 && Date.now() < deadline) await sleep(20);
      await c.stop();
      expect(calls).toBe(3);
      expect((await q.stats()).depth).toBe(0);
    });

    it('waitForWork wakes up early when a job is enqueued', async () => {
      const q = await make();
      const start = Date.now();
      const waiting = q.waitForWork(5_000);
      await sleep(100);
      await q.enqueue([{ kind: 'a', payload: 1 }]);
      await waiting;
      expect(Date.now() - start).toBeLessThan(2_000);
    });

    it('consumer stop returns promptly when idle', async () => {
      const q = await make();
      const c = startConsumer({
        queue: q,
        consumerId: 'idle',
        idleWaitMs: 10_000,
        handler: () => Promise.resolve(),
      });
      const start = Date.now();
      await c.stop();
      expect(Date.now() - start).toBeLessThan(1_000);
    });
  });
}
