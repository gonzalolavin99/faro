import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type { AlertConfig } from '../config.js';
import type { Db } from '../db/index.js';
import type { AlertAction } from '../db/schema.js';
import { appendToSink, postWebhook, sign, SIGNATURE_HEADER } from './deliver.js';

/** A new webhook secret: 32 random bytes, prefixed so it is recognisable in configs. */
export const newWebhookSecret = (): string => `whsec_${randomBytes(32).toString('base64url')}`;

/** Retry delay after `attempts` failed tries: 30 s, 1 min, 2 min … capped at 1 h. */
export const backoffMs = (attempts: number): number =>
  Math.min(3_600_000, 30_000 * 2 ** Math.max(0, attempts - 1));

const BATCH = 20;

interface Claimed {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  action: AlertAction;
  secret: string | null;
}

export interface SenderOptions {
  config: AlertConfig;
  publicUrl: string | undefined;
  now?: () => Date;
  log?: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
}

/**
 * Drains `alert_outbox` (PLAN §7.5): claims due deliveries with `SKIP LOCKED` (several worker
 * processes can run it), sends them, and records the outcome. Delivery is at-least-once:
 * receivers deduplicate with the `x-faro-delivery` id.
 */
export class AlertSender {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;
  private again = false;
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly o: SenderOptions,
  ) {
    this.now = o.now ?? (() => new Date());
  }

  start(): this {
    this.schedule(0);
    return this;
  }

  /** Wake up now (the worker just queued alerts). */
  kick(): void {
    if (this.stopped) return;
    if (this.running) this.again = true;
    else this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.running = this.drain()
        .then(() => undefined)
        .catch((err: unknown) => {
          this.o.log?.error({ err }, 'alert sender failed');
        })
        .finally(() => {
          this.running = undefined;
          const more = this.again;
          this.again = false;
          this.schedule(more ? 0 : this.o.config.pollMs);
        });
    }, ms);
    this.timer.unref();
  }

  /** Send everything due now; returns how many deliveries were attempted. */
  async drain(): Promise<number> {
    let total = 0;
    for (;;) {
      const batch = await this.claim();
      if (batch.length === 0) return total;
      total += batch.length;
      await Promise.all(batch.map((d) => this.deliver(d)));
      if (this.stopped) return total;
    }
  }

  private async claim(): Promise<Claimed[]> {
    const now = this.now();
    // Long enough for one try; a crashed sender's claim expires and another one retries.
    const lockedUntil = new Date(now.getTime() + this.o.config.timeoutMs * 2 + 5_000);
    const r = await sql<Claimed>`
      WITH due AS (
        SELECT id FROM alert_outbox
        WHERE state = 'pending' AND next_attempt_at <= ${now}
          AND (locked_until IS NULL OR locked_until < ${now})
        ORDER BY next_attempt_at, id
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE alert_outbox o
      SET attempts = o.attempts + 1, locked_until = ${lockedUntil}
      FROM due, alert_rules r
      WHERE o.id = due.id AND r.id = o.rule_id
      RETURNING o.id, o.kind, o.payload, o.attempts, r.action, r.secret`.execute(this.db);
    return r.rows;
  }

  private async deliver(d: Claimed): Promise<void> {
    const issue = d.payload.issue as { id?: string } | undefined;
    const body = JSON.stringify({
      id: d.id,
      ...d.payload,
      ...(issue?.id && this.o.publicUrl
        ? { url: `${this.o.publicUrl.replace(/\/+$/, '')}/issues/${issue.id}` }
        : {}),
    });
    try {
      if (d.action.type === 'webhook') {
        if (!d.secret) throw new Error('webhook rule has no secret');
        await postWebhook(d.action.url, body, {
          timeoutMs: this.o.config.timeoutMs,
          allowPrivate: this.o.config.allowPrivate,
          allowedHosts: this.o.config.allowedHosts,
          headers: {
            [SIGNATURE_HEADER]: sign(d.secret, Math.floor(this.now().getTime() / 1000), body),
            'x-faro-delivery': d.id,
            'x-faro-event': d.kind,
          },
        });
      } else {
        const dir = this.o.config.fileDir;
        if (!dir) throw new Error('file sinks are disabled (FARO_ALERT_FILE_DIR is not set)');
        await appendToSink(dir, d.action.file, body);
      }
      await this.db
        .updateTable('alert_outbox')
        .set({ state: 'sent', sent_at: this.now(), locked_until: null, last_error: null })
        .where('id', '=', d.id)
        .execute();
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      const final = d.attempts >= this.o.config.maxAttempts;
      await this.db
        .updateTable('alert_outbox')
        .set({
          state: final ? 'failed' : 'pending',
          next_attempt_at: new Date(this.now().getTime() + backoffMs(d.attempts)),
          locked_until: null,
          last_error: message,
        })
        .where('id', '=', d.id)
        .execute();
      this.o.log?.warn(
        { delivery: d.id, attempts: d.attempts, err: message },
        'alert delivery failed',
      );
    }
  }
}
