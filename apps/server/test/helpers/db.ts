import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createDb, type Db } from '../../src/db/index.js';
import { migrateToLatest } from '../../src/db/migrate.js';

/** Admin connection used to create throwaway databases. Set in CI; locally see .env.example. */
export const TEST_DATABASE_URL = process.env.FARO_TEST_DATABASE_URL;

/** Use as `describe.skipIf(!hasTestDb)` — but CI must never silently skip. */
export const hasTestDb = TEST_DATABASE_URL !== undefined && TEST_DATABASE_URL !== '';
if (!hasTestDb && process.env.CI) {
  throw new Error('FARO_TEST_DATABASE_URL must be set in CI');
}

export interface TestDatabase {
  url: string;
  db: Db;
  drop(): Promise<void>;
}

/** Create an empty, uniquely named database (optionally migrated). Each test file gets its own. */
export async function createTestDatabase(
  options: { migrate?: boolean } = {},
): Promise<TestDatabase> {
  if (!TEST_DATABASE_URL) throw new Error('FARO_TEST_DATABASE_URL is not set');
  const name = `faro_t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  const db = createDb(url.toString(), { poolMax: 5 });
  if (options.migrate ?? true) await migrateToLatest(db);

  return {
    url: url.toString(),
    db,
    async drop() {
      await db.destroy();
      const c = new pg.Client({ connectionString: TEST_DATABASE_URL });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}
