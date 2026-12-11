import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import type { Config } from './config.js';
import { createDb, type Db } from './db/index.js';
import { migrateToLatest } from './db/migrate.js';
import { ensureEventPartitions } from './db/partitions.js';
import { ProjectCache } from './ingest/index.js';
import { PgQueue } from './queue/index.js';
import { Symbolicator } from './sourcemaps/symbolicate.js';
import { startWorkers } from './worker/index.js';

export const EVENTS_QUEUE = 'events';

/** Days of event partitions kept ready ahead of time (today included). */
export const PARTITIONS_AHEAD = 4;

export interface RunningServer {
  app: FastifyInstance;
  db: Db;
  url: string;
  /** Graceful shutdown: stop accepting requests, drain, close pools. Bounded by the configured timeout. */
  close(): Promise<void>;
}

export async function startServer(config: Config): Promise<RunningServer> {
  let onIdleError: (err: Error) => void = () => undefined;
  const db = createDb(config.databaseUrl, {
    poolMax: config.dbPoolMax,
    onIdleError: (err) => {
      onIdleError(err);
    },
  });
  const queue = new PgQueue(db, {
    name: EVENTS_QUEUE,
    ...(config.roles.has('worker') ? { listenUrl: config.databaseUrl } : {}),
  });
  const projects = new ProjectCache(db, config.projectCacheTtlMs);
  const app = buildApp({ config, db, queue, projects });
  onIdleError = (err) => {
    app.log.warn({ err }, 'idle database connection failed; it was discarded');
  };
  try {
    if (config.migrateOnBoot) {
      for (const line of await migrateToLatest(db)) app.log.info(line);
    }
    const created = await ensureEventPartitions(db, new Date(), PARTITIONS_AHEAD);
    if (created.length > 0) app.log.info({ partitions: created }, 'created event partitions');
    const url = await app.listen({ host: config.host, port: config.port });
    const workers = config.roles.has('worker')
      ? startWorkers({
          db,
          queue,
          projects,
          concurrency: config.workerConcurrency,
          batchSize: config.workerBatchSize,
          logger: app.log,
          symbolicator: new Symbolicator(db, { cacheBytes: config.sourcemapCacheBytes }),
          alerts: { config: config.alerts, publicUrl: config.publicUrl },
        })
      : undefined;
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= (async () => {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            app.log.warn('shutdown timeout reached, forcing close');
            resolve();
          }, config.shutdownTimeoutMs);
          timer.unref();
        });
        await Promise.race([Promise.all([app.close(), workers?.stop()]), timeout]);
        clearTimeout(timer);
        await queue.close();
        await db.destroy();
      })();
      return closing;
    };
    return { app, db, url, close };
  } catch (err) {
    await app.close().catch(() => undefined);
    await queue.close().catch(() => undefined);
    await db.destroy().catch(() => undefined);
    throw err;
  }
}
