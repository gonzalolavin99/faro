import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db/index.js';
import { PgQueue } from '../src/queue/index.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

const configFor = (url: string) => loadConfig({ FARO_DATABASE_URL: url, FARO_LOG_LEVEL: 'silent' });

describe('health endpoints without a database', () => {
  const url = 'postgres://nobody:nothing@127.0.0.1:1/none';
  const db = createDb(url, { poolMax: 1 });
  const app = buildApp({ config: configFor(url), db, queue: new PgQueue(db) });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('/healthz is always ok (liveness)', async () => {
    const r = await app.inject({ url: '/healthz' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ status: 'ok' });
  });

  it('/readyz is 503 when the database is unreachable', async () => {
    const r = await app.inject({ url: '/readyz' });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ status: 'unavailable', reason: 'database' });
  });

  it('unknown routes use the JSON error shape', async () => {
    const r = await app.inject({ url: '/nope' });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: { code: 'not_found', message: 'Route not found' } });
  });
});

describe.skipIf(!hasTestDb)('health endpoints with a database', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t.drop();
  });

  it('/readyz is ready and lists the roles', async () => {
    const app = buildApp({ config: configFor(t.url), db: t.db, queue: new PgQueue(t.db) });
    const r = await app.inject({ url: '/readyz' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ status: 'ready', roles: ['ingest', 'worker', 'api', 'web'] });
    await app.close();
  });
});
