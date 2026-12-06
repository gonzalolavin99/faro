import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Config } from './config.js';
import type { Db } from './db/index.js';

export interface AppDeps {
  config: Config;
  db: Db;
}

const REDACT = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-faro-key"]',
  'req.query.key',
];

export function buildApp({ config, db }: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: { level: config.logLevel, redact: { paths: REDACT, censor: '[redacted]' } },
    // Per-request logs only at debug/trace: ingest traffic would drown everything else.
    logController: new LogController({
      disableRequestLogging: config.logLevel !== 'debug' && config.logLevel !== 'trace',
    }),
    // Never trust X-Forwarded-For by default; client IPs are not stored anyway.
    trustProxy: false,
    bodyLimit: 1_000_000,
    return503OnClosing: true,
  });

  let shuttingDown = false;
  app.addHook('preClose', () => {
    shuttingDown = true;
  });

  app.get('/healthz', () => ({ status: 'ok' }));

  app.get('/readyz', async (_req, reply) => {
    if (shuttingDown) return reply.code(503).send({ status: 'shutting_down' });
    try {
      await sql`SELECT 1`.execute(db);
      return { status: 'ready', roles: [...config.roles] };
    } catch (err) {
      app.log.warn({ err }, 'readiness check failed: database');
      return reply.code(503).send({ status: 'unavailable', reason: 'database' });
    }
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({ error: { code: 'not_found', message: 'Route not found' } }),
  );

  app.setErrorHandler((err: { statusCode?: number; message?: string }, req, reply) => {
    const status = err.statusCode !== undefined && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, 'request failed');
    return reply.code(status).send({
      error: {
        code: status >= 500 ? 'internal' : 'bad_request',
        message: status >= 500 ? 'Internal server error' : (err.message ?? 'Bad request'),
      },
    });
  });

  return app;
}
