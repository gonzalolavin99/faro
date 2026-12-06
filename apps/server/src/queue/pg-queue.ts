import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import type { Database } from '../db/schema.js';
import {
  backoffMs,
  type DeadJob,
  type EnqueueItem,
  type Job,
  type NackOptions,
  type Queue,
  type QueueStats,
  type ReserveOptions,
} from './types.js';

export const NOTIFY_CHANNEL = 'faro_jobs';

export interface PgQueueOptions {
  name?: string;
  defaultMaxAttempts?: number;
  /** Connection string for a dedicated LISTEN connection. Without it, waitForWork just waits. */
  listenUrl?: string;
  backoff?: (attempt: number) => number;
}

interface JobRow {
  id: string;
  kind: string;
  payload: unknown;
  attempts: number;
  max_attempts: number;
}

const lease = (id: string, attempts: number): string => `${id}:${attempts}`;
const parseLease = (job: Job): { id: string; attempts: number } => {
  const [id = '', attempts = '0'] = job.lease.split(':');
  return { id, attempts: Number(attempts) };
};

/**
 * Postgres queue on the `jobs` table: `FOR UPDATE SKIP LOCKED` for reservation, leases via
 * `locked_until`, `LISTEN/NOTIFY` to wake idle consumers. All times use the database clock.
 */
export class PgQueue implements Queue {
  readonly name: string;
  private readonly defaultMaxAttempts: number;
  private readonly backoff: (attempt: number) => number;
  private listener: pg.Client | undefined;
  private listenerReady: Promise<void> | undefined;
  private readonly waiters = new Set<() => void>();
  private closed = false;

  constructor(
    private readonly db: Kysely<Database>,
    private readonly options: PgQueueOptions = {},
  ) {
    this.name = options.name ?? 'default';
    this.defaultMaxAttempts = options.defaultMaxAttempts ?? 5;
    this.backoff = options.backoff ?? ((a) => backoffMs(a));
  }

  async enqueue<T>(items: readonly EnqueueItem<T>[]): Promise<string[]> {
    if (items.length === 0) return [];
    const rows = await this.db
      .insertInto('jobs')
      .values(
        items.map((it) => ({
          queue: this.name,
          kind: it.kind,
          payload: JSON.stringify(it.payload),
          max_attempts: it.maxAttempts ?? this.defaultMaxAttempts,
          run_after: sql<Date>`now() + make_interval(secs => ${(it.delayMs ?? 0) / 1000})`,
        })),
      )
      .returning('id')
      .execute();
    await sql`SELECT pg_notify(${NOTIFY_CHANNEL}, ${this.name})`.execute(this.db);
    return rows.map((r) => r.id);
  }

  async reserve({ max, visibilityTimeoutMs, consumer }: ReserveOptions): Promise<Job[]> {
    if (max <= 0) return [];
    // Jobs whose lease expired on their last allowed attempt crashed every time: dead-letter them.
    await sql`
      UPDATE jobs SET dead_at = now(), locked_until = NULL, locked_by = NULL,
        last_error = coalesce(last_error, 'lease expired on the last attempt (consumer crashed?)')
      WHERE queue = ${this.name} AND dead_at IS NULL AND attempts >= max_attempts
        AND locked_until IS NOT NULL AND locked_until < now()`.execute(this.db);

    const r = await sql<JobRow>`
      WITH picked AS (
        SELECT id FROM jobs
        WHERE queue = ${this.name} AND dead_at IS NULL AND run_after <= now()
          AND (locked_until IS NULL OR locked_until < now())
          AND attempts < max_attempts
        ORDER BY run_after, id
        LIMIT ${max}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE jobs j
      SET attempts = j.attempts + 1,
          locked_until = now() + make_interval(secs => ${visibilityTimeoutMs / 1000}),
          locked_by = ${consumer}
      FROM picked WHERE j.id = picked.id
      RETURNING j.id, j.kind, j.payload, j.attempts, j.max_attempts`.execute(this.db);

    return r.rows
      .sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)))
      .map((row) => ({
        id: row.id,
        kind: row.kind,
        payload: row.payload,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        lease: lease(row.id, row.attempts),
      }));
  }

  async ack(job: Job): Promise<boolean> {
    const { id, attempts } = parseLease(job);
    const r = await this.db
      .deleteFrom('jobs')
      .where('id', '=', id)
      .where('attempts', '=', attempts)
      .where('dead_at', 'is', null)
      .where(sql<boolean>`locked_until >= now()`)
      .executeTakeFirst();
    return r.numDeletedRows > 0n;
  }

  async nack(job: Job, { error, retryAfterMs }: NackOptions): Promise<'retry' | 'dead' | 'stale'> {
    const { id, attempts } = parseLease(job);
    const delay = retryAfterMs ?? this.backoff(attempts);
    const r = await sql<{ dead: boolean }>`
      UPDATE jobs SET
        locked_until = NULL, locked_by = NULL, last_error = ${error.slice(0, 2_000)},
        dead_at = CASE WHEN attempts >= max_attempts THEN now() END,
        run_after = now() + make_interval(secs => ${delay / 1000})
      WHERE id = ${id} AND attempts = ${attempts} AND dead_at IS NULL AND locked_until >= now()
      RETURNING dead_at IS NOT NULL AS dead`.execute(this.db);
    const row = r.rows[0];
    if (!row) return 'stale';
    return row.dead ? 'dead' : 'retry';
  }

  async release(job: Job): Promise<boolean> {
    const { id, attempts } = parseLease(job);
    const r = await sql`
      UPDATE jobs SET locked_until = NULL, locked_by = NULL, attempts = attempts - 1
      WHERE id = ${id} AND attempts = ${attempts} AND dead_at IS NULL AND locked_until >= now()`.execute(
      this.db,
    );
    const released = (r.numAffectedRows ?? 0n) > 0n;
    if (released) await sql`SELECT pg_notify(${NOTIFY_CHANNEL}, ${this.name})`.execute(this.db);
    return released;
  }

  async stats(): Promise<QueueStats> {
    const r = await sql<{ depth: string; oldest_ms: string | null; dead: string }>`
      SELECT
        count(*) FILTER (WHERE dead_at IS NULL) AS depth,
        (extract(epoch FROM now() - min(run_after) FILTER (
          WHERE dead_at IS NULL AND run_after <= now()
            AND (locked_until IS NULL OR locked_until < now()))) * 1000)::bigint AS oldest_ms,
        count(*) FILTER (WHERE dead_at IS NOT NULL) AS dead
      FROM jobs WHERE queue = ${this.name}`.execute(this.db);
    const row = r.rows[0];
    return {
      depth: Number(row?.depth ?? 0),
      oldestReadyAgeMs: Math.max(0, Number(row?.oldest_ms ?? 0)),
      dead: Number(row?.dead ?? 0),
    };
  }

  async listDead(limit = 50): Promise<DeadJob[]> {
    const rows = await this.db
      .selectFrom('jobs')
      .select(['id', 'kind', 'payload', 'attempts', 'last_error', 'dead_at'])
      .where('queue', '=', this.name)
      .where('dead_at', 'is not', null)
      .orderBy('dead_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      payload: r.payload,
      attempts: r.attempts,
      lastError: r.last_error,
      deadAt: r.dead_at ?? new Date(0),
    }));
  }

  async retryDead(id: string): Promise<boolean> {
    const r = await this.db
      .updateTable('jobs')
      .set({ dead_at: null, attempts: 0, run_after: sql<Date>`now()`, locked_until: null })
      .where('id', '=', id)
      .where('queue', '=', this.name)
      .where('dead_at', 'is not', null)
      .executeTakeFirst();
    if (r.numUpdatedRows > 0n) {
      await sql`SELECT pg_notify(${NOTIFY_CHANNEL}, ${this.name})`.execute(this.db);
      return true;
    }
    return false;
  }

  async waitForWork(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.closed || signal?.aborted) return;
    await this.ensureListener().catch(() => undefined); // degrade to plain polling
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  private ensureListener(): Promise<void> {
    if (!this.options.listenUrl) return Promise.resolve();
    this.listenerReady ??= (async () => {
      const client = new pg.Client({ connectionString: this.options.listenUrl });
      client.on('notification', (msg) => {
        if (msg.payload === this.name) this.wakeAll();
      });
      client.on('error', () => {
        // Connection lost: fall back to polling and reconnect on the next wait.
        this.listener = undefined;
        this.listenerReady = undefined;
      });
      await client.connect();
      await client.query(`LISTEN ${NOTIFY_CHANNEL}`);
      this.listener = client;
    })();
    return this.listenerReady;
  }

  private wakeAll(): void {
    for (const w of [...this.waiters]) w();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.wakeAll();
    const l = this.listener;
    this.listener = undefined;
    this.listenerReady = undefined;
    await l?.end().catch(() => undefined);
  }
}
