import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Content Security Policy for the dashboard (PLAN §10): only same-origin scripts, styles and
 * requests; no inline scripts, plugins, framing or `<base>` tricks. Event data is untrusted, so
 * even an escaping bug in the UI cannot load or run anything from elsewhere.
 */
export const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(reply: FastifyReply): void {
  reply.header('content-security-policy', DASHBOARD_CSP);
  reply.header('x-content-type-options', 'nosniff');
  reply.header('x-frame-options', 'DENY');
  reply.header('referrer-policy', 'same-origin');
  reply.header('cross-origin-opener-policy', 'same-origin');
}

export interface WebOptions {
  root: string;
}

/**
 * The `web` role: serves the built dashboard. File names under `/assets/` are content-hashed
 * and cached for a year; everything else (index.html) is revalidated so deploys show at once.
 * Returns false when the dashboard was not built.
 */
export function registerWeb(app: FastifyInstance, { root }: WebOptions): boolean {
  if (!existsSync(join(root, 'index.html'))) {
    app.log.warn(
      { root },
      'web role: dashboard not built (run `npm run build`, or set FARO_WEB_DIR); serving the API only',
    );
    return false;
  }
  void app.register(fastifyStatic, {
    root,
    prefix: '/',
    wildcard: true,
    dotfiles: 'ignore',
    setHeaders: (res, path) => {
      securityHeaders(res);
      res.header(
        'cache-control',
        path.startsWith(join(root, 'assets')) ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
    },
  });
  return true;
}

/**
 * Client-side routes (`/projects/1/issues`) are served index.html. API paths, non-GET
 * requests and non-HTML clients keep the JSON 404.
 */
export function isDashboardRoute(req: FastifyRequest): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const path = req.url.split('?')[0] ?? '';
  if (path === '/api' || path.startsWith('/api/')) return false;
  // A path with a file extension is a missing asset, not a route.
  if (/\.[a-z0-9]+$/i.test(path)) return false;
  return (req.headers.accept ?? '').includes('text/html');
}

/** index.html for a client-side route (headers come from `setHeaders` above). */
export function sendDashboard(reply: FastifyReply): FastifyReply {
  return reply.sendFile('index.html');
}
