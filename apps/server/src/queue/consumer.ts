import type { Job, Queue } from './types.js';

export interface ConsumerLogger {
  error(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface ConsumerOptions {
  queue: Queue;
  /** Process one job. Throwing (or rejecting) nacks it with the error message. */
  handler?: (job: Job) => Promise<void>;
  /**
   * Process a whole batch at once (preferred when jobs can share work). Resolves with the
   * failed jobs and their errors; every other job is acked. Rejecting nacks the whole batch.
   */
  batchHandler?: (jobs: Job[]) => Promise<Map<string, Error>>;
  consumerId: string;
  batchSize?: number;
  visibilityTimeoutMs?: number;
  /** Max wait when idle before polling again (LISTEN/NOTIFY usually wakes earlier). */
  idleWaitMs?: number;
  logger?: ConsumerLogger;
}

export interface Consumer {
  /** Stop reserving, let in-flight jobs finish, release jobs not started. */
  stop(): Promise<void>;
  readonly done: Promise<void>;
}

/**
 * Generic consumer loop over any `Queue`. Jobs of a batch run concurrently; the loop never throws
 * (queue errors are logged and retried after a pause).
 */
export function startConsumer(options: ConsumerOptions): Consumer {
  const {
    queue,
    handler,
    batchHandler,
    consumerId,
    batchSize = 10,
    visibilityTimeoutMs = 30_000,
    idleWaitMs = 2_000,
    logger,
  } = options;
  if ((handler === undefined) === (batchHandler === undefined)) {
    throw new Error('startConsumer needs exactly one of handler or batchHandler');
  }
  const abort = new AbortController();

  const settle = async (job: Job, error: Error | undefined): Promise<void> => {
    if (error === undefined) {
      const acked = await queue.ack(job);
      if (!acked) logger?.warn({ jobId: job.id }, 'ack ignored: lease expired before completion');
      return;
    }
    const outcome = await queue.nack(job, { error: error.message });
    if (outcome === 'dead') {
      logger?.error({ jobId: job.id, kind: job.kind, err: error }, 'job dead-lettered');
    }
  };

  const runBatch = async (jobs: Job[]): Promise<void> => {
    if (abort.signal.aborted) {
      await Promise.all(jobs.map((j) => queue.release(j)));
      return;
    }
    let failures: Map<string, Error>;
    try {
      failures = await (batchHandler as NonNullable<typeof batchHandler>)(jobs);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      failures = new Map(jobs.map((j) => [j.id, e]));
    }
    await Promise.all(jobs.map((j) => settle(j, failures.get(j.id)).catch(() => undefined)));
  };

  const runJob = async (job: Job): Promise<void> => {
    if (abort.signal.aborted) {
      await queue.release(job);
      return;
    }
    let error: Error | undefined;
    try {
      await (handler as NonNullable<typeof handler>)(job);
    } catch (err) {
      error = err instanceof Error ? err : new Error(String(err));
    }
    await settle(job, error);
  };

  const loop = async (): Promise<void> => {
    while (!abort.signal.aborted) {
      try {
        const jobs = await queue.reserve({
          max: batchSize,
          visibilityTimeoutMs,
          consumer: consumerId,
        });
        if (jobs.length === 0) {
          await queue.waitForWork(idleWaitMs, abort.signal);
          continue;
        }
        if (batchHandler) await runBatch(jobs);
        else await Promise.all(jobs.map((j) => runJob(j).catch(() => undefined)));
      } catch (err) {
        logger?.error({ err }, 'queue error; retrying');
        await queue.waitForWork(Math.min(idleWaitMs, 1_000), abort.signal);
      }
    }
  };

  const done = loop();
  return {
    done,
    async stop() {
      abort.abort();
      await done;
    },
  };
}
