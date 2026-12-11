import type { FastifyInstance } from 'fastify';
import { readCookie, sessionCookie } from '../auth/cookies.js';
import { lookupSession, SESSION_COOKIE } from '../auth/sessions.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { ApiError } from '../http-error.js';
import type { ProjectCache, RateLimiter } from '../ingest/index.js';
import type { Queue } from '../queue/index.js';
import { alertRoutes } from './alert-routes.js';
import { authRoutes } from './auth-routes.js';
import { issueRoutes } from './issue-routes.js';
import { buildOpenApi } from './openapi.js';
import { projectRoutes } from './project-routes.js';
import { releaseRoutes } from './release-routes.js';
import { userRoutes } from './user-routes.js';

export interface ApiOptions {
  db: Db;
  config: Config;
  /** Invalidated when keys or settings change, so ingest sees it at once on this node. */
  projects: ProjectCache;
  /** Login attempts. */
  rateLimiter: RateLimiter;
  /** Where source map uploads enqueue re-symbolication (optional: skipped without a queue). */
  queue?: Queue | undefined;
}

/** Header every mutating dashboard request must carry (CSRF defence on top of SameSite=Lax). */
export const CSRF_HEADER = 'x-faro-csrf';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Management API under `/api/v1` (session cookie auth). Mount with `prefix: '/api/v1'`.
 * Same-origin only: no CORS headers are ever sent here.
 */
export function apiRoutes(app: FastifyInstance, opts: ApiOptions): Promise<void> {
  const policy = { idleMs: opts.config.sessionIdleMs, maxMs: opts.config.sessionMaxMs };
  app.decorateRequest('user', null);

  app.addHook('onRequest', async (req, reply) => {
    // Token requests (CI) are exempt: browsers cannot send Authorization cross-site unasked.
    if (
      !SAFE_METHODS.has(req.method) &&
      req.headers[CSRF_HEADER] === undefined &&
      req.headers.authorization === undefined
    ) {
      throw new ApiError(403, 'csrf', `Missing ${CSRF_HEADER} header`);
    }
    const id = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (!id) return;
    const s = await lookupSession(opts.db, id, policy);
    if (!s) return;
    req.user = s.user;
    if (s.refreshed) {
      reply.header(
        'set-cookie',
        sessionCookie(SESSION_COOKIE, id, {
          expires: s.expiresAt,
          secure: opts.config.cookieSecure,
        }),
      );
    }
  });

  // Responses carry private data: never cache them.
  app.addHook('onSend', (_req, reply, payload, done) => {
    reply.header('cache-control', 'no-store');
    done(null, payload);
  });

  authRoutes(app, opts);
  userRoutes(app, opts);
  projectRoutes(app, opts);
  issueRoutes(app, opts);
  alertRoutes(app, opts);

  let openapi: Record<string, unknown> | undefined;
  app.get('/openapi.json', () => (openapi ??= buildOpenApi()));
  // A child context (its own body parser); pass only our options, not the parent's `prefix`.
  const { db, config, projects, rateLimiter, queue } = opts;
  void app.register(releaseRoutes, { db, config, projects, rateLimiter, queue });
  return Promise.resolve();
}
