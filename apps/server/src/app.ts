import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { apiRoutes } from './api/index.js';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import { ApiError } from './http-error.js';
import { ingestRoutes, MemoryRateLimiter, ProjectCache, type RateLimiter } from './ingest/index.js';
import type { Queue } from './queue/index.js';
import { isDashboardRoute, registerWeb, sendDashboard } from './web.js';

export interface AppDeps {
  config: Config;
  db: Db;
  /** Events queue; required when the `ingest` role is enabled. */
  queue?: Queue;
  rateLimiter?: RateLimiter;
  loginRateLimiter?: RateLimiter;
  projects?: ProjectCache;
}

const REDACT = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-faro-key"]',
  'req.query.key',
];

export function buildApp({ config, db, queue, ...deps }: AppDeps): FastifyInstance {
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

  const projects = deps.projects ?? new ProjectCache(db, config.projectCacheTtlMs);

  if (config.roles.has('ingest')) {
    if (!queue) throw new Error('the ingest role needs a queue');
    void app.register(ingestRoutes, {
      queue,
      projects,
      rateLimiter: deps.rateLimiter ?? new MemoryRateLimiter(),
      rateLimitPerMinute: config.ingestRateLimitPerMinute,
      queueMaxDepth: config.queueMaxDepth,
    });
  }

  if (config.roles.has('api')) {
    void app.register(apiRoutes, {
      prefix: '/api/v1',
      db,
      config,
      projects,
      queue,
      rateLimiter: deps.loginRateLimiter ?? new MemoryRateLimiter(),
    });
  }

  const webReady = config.roles.has('web') && registerWeb(app, { root: config.webDir });

  app.setNotFoundHandler((req, reply) => {
    if (webReady && isDashboardRoute(req)) return sendDashboard(reply);
    return reply.code(404).send({ error: { code: 'not_found', message: 'Route not found' } });
  });

  app.setErrorHandler((err: { statusCode?: number; message?: string }, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
    }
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
