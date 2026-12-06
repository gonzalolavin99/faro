import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

describe.skipIf(!hasTestDb)('startServer', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase({ migrate: false });
  });
  afterAll(async () => {
    await t.drop();
  });

  it('migrates on boot, serves HTTP and shuts down gracefully', async () => {
    const config = loadConfig({
      FARO_DATABASE_URL: t.url,
      FARO_PORT: '0',
      FARO_HOST: '127.0.0.1',
      FARO_LOG_LEVEL: 'silent',
    });
    const server = await startServer(config);
    const res = await fetch(`${server.url}/readyz`);
    expect(res.status).toBe(200);

    const tables = await t.db
      .selectFrom('faro_meta')
      .selectAll()
      .execute()
      .then(() => true);
    expect(tables).toBe(true);

    await Promise.all([server.close(), server.close()]); // idempotent
    await expect(fetch(`${server.url}/healthz`)).rejects.toThrow();
  });

  it('fails fast and cleans up when the database is unreachable', async () => {
    const config = loadConfig({
      FARO_DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
      FARO_PORT: '0',
      FARO_LOG_LEVEL: 'silent',
    });
    await expect(startServer(config)).rejects.toThrow();
  });
});
