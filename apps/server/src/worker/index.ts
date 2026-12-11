import type { FastifyBaseLogger } from 'fastify';
import { AlertSender } from '../alerts/sender.js';
import type { AlertConfig } from '../config.js';
import type { Db } from '../db/index.js';
import type { ProjectCache } from '../ingest/index.js';
import { startConsumer, type Consumer, type Queue } from '../queue/index.js';
import type { Symbolicator } from '../sourcemaps/symbolicate.js';
import { EventProcessor } from './process-events.js';

export { EventProcessor, type BatchOutcome, type ProcessedEvent } from './process-events.js';
export { REPROCESS_JOB_KIND, reprocessRelease, type ReprocessJobPayload } from './reprocess.js';

export interface WorkerOptions {
  db: Db;
  queue: Queue;
  projects: ProjectCache;
  concurrency: number;
  batchSize: number;
  logger: FastifyBaseLogger;
  symbolicator?: Symbolicator;
  /** Alert delivery (FA-20); without it alerts stay queued in the outbox. */
  alerts?: { config: AlertConfig; publicUrl: string | undefined };
}

/** Start `concurrency` consumer loops on the events queue. */
export function startWorkers(o: WorkerOptions): { stop(): Promise<void> } {
  const processor = new EventProcessor(
    o.db,
    o.projects,
    () => new Date(),
    o.symbolicator,
    o.logger,
  );
  const sender = o.alerts
    ? new AlertSender(o.db, { ...o.alerts, log: o.logger }).start()
    : undefined;
  if (sender) {
    processor.onAlertsQueued = () => {
      sender.kick();
    };
  }
  const consumers: Consumer[] = Array.from({ length: o.concurrency }, (_, i) =>
    startConsumer({
      queue: o.queue,
      consumerId: `${process.pid}-${i}`,
      batchSize: o.batchSize,
      batchHandler: processor.handleBatch,
      logger: o.logger,
    }),
  );
  return {
    async stop() {
      await Promise.all(consumers.map((c) => c.stop()));
      await sender?.stop();
    },
  };
}
