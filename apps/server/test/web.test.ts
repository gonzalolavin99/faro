import type { FastifyInstance } from 'fastify';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db/index.js';
import { PgQueue } from '../src/queue/index.js';
import { DASHBOARD_CSP } from '../src/web.js';

// The web role needs no database: point the pool at nothing.
const DB_URL = 'postgres://nobody:nothing@127.0.0.1:1/none';
const HTML = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };

function appWith(env: Record<string, string>) {
  const db = createDb(DB_URL, { poolMax: 1 });
  const config = loadConfig({ FARO_DATABASE_URL: DB_URL, FARO_LOG_LEVEL: 'silent', ...env });
  const app = buildApp({ config, db, queue: new PgQueue(db) });
  return {
    app,
    close: async () => {
      await app.close();
      await db.destroy();
    },
  };
}

describe('web role (dashboard)', () => {
  let dir: string;
  let app: FastifyInstance;
  let close: () => Promise<void>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'faro-web-'));
    writeFileSync(
      join(dir, 'index.html'),
      '<!doctype html><title>faro</title><div id="root"></div>',
    );
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
    writeFileSync(join(dir, '.env'), 'SECRET=1');
    ({ app, close } = appWith({ FARO_WEB_DIR: dir }));
  });
  afterAll(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves index.html at / with the CSP and security headers, revalidated on every load', async () => {
    const r = await app.inject({ url: '/', headers: HTML });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/html/);
    expect(r.body).toContain('<div id="root">');
    expect(r.headers['content-security-policy']).toBe(DASHBOARD_CSP);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['cache-control']).toBe('no-cache');
  });

  it('the CSP allows no inline or third-party scripts and no framing', () => {
    expect(DASHBOARD_CSP).toContain("script-src 'self'");
    expect(DASHBOARD_CSP).not.toContain('unsafe-inline');
    expect(DASHBOARD_CSP).not.toContain('unsafe-eval');
    expect(DASHBOARD_CSP).toContain("frame-ancestors 'none'");
  });

  it('serves client-side routes (deep links) with index.html', async () => {
    const r = await app.inject({ url: '/projects/12/issues?status=resolved&q=x', headers: HTML });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('<div id="root">');
    expect(r.headers['content-security-policy']).toBe(DASHBOARD_CSP);
  });

  it('caches hashed assets for a year', async () => {
    const r = await app.inject({ url: '/assets/index-abc123.js' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });

  it('keeps JSON 404s for API paths, missing assets, other methods and non-HTML clients', async () => {
    for (const req of [
      { url: '/api/v1/nope', headers: HTML },
      { url: '/api/nope', headers: HTML },
      { url: '/assets/missing.js', headers: HTML },
      { url: '/projects/1/issues', headers: { accept: 'application/json' } },
      { url: '/projects/1/issues', method: 'POST' as const, headers: HTML },
    ]) {
      const r = await app.inject(req);
      expect(r.statusCode, req.url).toBe(404);
      expect(r.json(), req.url).toEqual({
        error: { code: 'not_found', message: 'Route not found' },
      });
    }
  });

  it('never serves dotfiles or files outside its directory', async () => {
    for (const url of [
      '/.env',
      '/../package.json',
      '/assets/../../etc/passwd',
      '/%2e%2e/%2e%2e/etc/passwd',
    ]) {
      const r = await app.inject({ url });
      expect(r.statusCode, url).toBe(404);
      expect(r.body, url).not.toContain('SECRET');
      expect(r.body, url).not.toContain('root:');
    }
  });

  it('leaves the API and health routes alone', async () => {
    const r = await app.inject({ url: '/healthz', headers: HTML });
    expect(r.json()).toEqual({ status: 'ok' });
    const me = await app.inject({ url: '/api/v1/auth/me', headers: HTML });
    expect(me.statusCode).toBe(401);
  });
});

describe('web role without a built dashboard', () => {
  it('serves the API only (JSON 404 for pages)', async () => {
    const { app, close } = appWith({ FARO_WEB_DIR: join(tmpdir(), 'faro-web-missing-dir') });
    try {
      const r = await app.inject({ url: '/', headers: HTML });
      expect(r.statusCode).toBe(404);
      expect(r.json()).toMatchObject({ error: { code: 'not_found' } });
    } finally {
      await close();
    }
  });

  it('is not served when the web role is off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'faro-web-'));
    writeFileSync(join(dir, 'index.html'), '<div id="root"></div>');
    const { app, close } = appWith({ FARO_WEB_DIR: dir, FARO_ROLES: 'api' });
    try {
      const r = await app.inject({ url: '/', headers: HTML });
      expect(r.statusCode).toBe(404);
    } finally {
      await close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
