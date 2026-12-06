import type { Job, Queue } from './types.js';

export interface ConsumerLogger {
  error(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface ConsumerOptions {
  queue: Queue;
  /** Process one job. Throwing (or rejecting) nacks it with the error message. */
  handler: (job: Job) => Promise<void>;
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
    consumerId,
    batchSize = 10,
    visibilityTimeoutMs = 30_000,
    idleWaitMs = 2_000,
    logger,
  } = options;
  const abort = new AbortController();

  const runJob = async (job: Job): Promise<void> => {
    if (abort.signal.aborted) {
      await queue.release(job);
      return;
    }
    try {
      await handler(job);
      const acked = await queue.ack(job);
      if (!acked) logger?.warn({ jobId: job.id }, 'ack ignored: lease expired before completion');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const outcome = await queue.nack(job, { error: message });
      if (outcome === 'dead')
        logger?.error({ jobId: job.id, kind: job.kind, err }, 'job dead-lettered');
    }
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
        await Promise.all(jobs.map((j) => runJob(j).catch(() => undefined)));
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
