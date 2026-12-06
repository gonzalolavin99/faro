/**
 * Queue contract (PLAN §3.1, ADR 0003). Delivery is at-least-once: a job can be delivered again
 * after a crash or an expired lease, so handlers must be idempotent.
 */
export interface Job<T = unknown> {
  id: string;
  kind: string;
  payload: T;
  /** Delivery attempts so far, including this one (starts at 1). */
  attempts: number;
  maxAttempts: number;
  /** Lease token: acks/nacks from an expired lease are ignored. */
  lease: string;
}

export interface EnqueueItem<T = unknown> {
  kind: string;
  payload: T;
  /** Do not deliver before this delay. */
  delayMs?: number;
  /** Override the queue's default max attempts. */
  maxAttempts?: number;
}

export interface ReserveOptions {
  /** Max jobs to reserve. */
  max: number;
  /** Lease length: if not acked/nacked in time, the job becomes deliverable again. */
  visibilityTimeoutMs: number;
  /** Identifies the consumer holding the lease (logs/debugging). */
  consumer: string;
}

export interface NackOptions {
  error: string;
  /** Explicit delay before the next attempt; default is exponential backoff with jitter. */
  retryAfterMs?: number;
}

export interface DeadJob {
  id: string;
  kind: string;
  payload: unknown;
  attempts: number;
  lastError: string | null;
  deadAt: Date;
}

export interface QueueStats {
  /** Jobs not dead: ready, delayed or in flight. */
  depth: number;
  /** Age of the oldest ready job in ms (0 when none). */
  oldestReadyAgeMs: number;
  dead: number;
}

export interface Queue {
  readonly name: string;
  enqueue<T>(items: readonly EnqueueItem<T>[]): Promise<string[]>;
  reserve(options: ReserveOptions): Promise<Job[]>;
  /** Remove a finished job. Returns false if the lease had expired (another consumer owns it now). */
  ack(job: Job): Promise<boolean>;
  /** Report a failure: schedule a retry, or dead-letter once attempts are exhausted. */
  nack(job: Job, options: NackOptions): Promise<'retry' | 'dead' | 'stale'>;
  /** Give a job back untouched (graceful shutdown): it does not count as an attempt. */
  release(job: Job): Promise<boolean>;
  stats(): Promise<QueueStats>;
  listDead(limit?: number): Promise<DeadJob[]>;
  /** Move a dead job back to the ready state with a fresh attempt budget. */
  retryDead(id: string): Promise<boolean>;
  /** Resolve when new jobs may be available, or after `timeoutMs`. Never rejects. */
  waitForWork(timeoutMs: number, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

/** Exponential backoff with full jitter: random in [0, min(cap, base·2^(attempt-1))]. */
export function backoffMs(attempt: number, baseMs = 1_000, capMs = 5 * 60_000): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(Math.random() * exp);
}
