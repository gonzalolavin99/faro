import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/db/index.js';
import { migrateDownAll, migrateToLatest, migrationNames } from '../src/db/migrate.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

describe.skipIf(!hasTestDb)('migrations', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase({ migrate: false });
  });
  afterAll(async () => {
    await t.drop();
  });

  const tables = async () => {
    const r = await sql<{ tablename: string }>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`.execute(t.db);
    return r.rows.map((x) => x.tablename);
  };

  it('migrates an empty database to the latest version', async () => {
    const log = await migrateToLatest(t.db);
    expect(log).toEqual(migrationNames().map((n) => `Up ${n}: Success`));
    expect(await tables()).toContain('faro_meta');
  });

  it('is a no-op when already up to date', async () => {
    expect(await migrateToLatest(t.db)).toEqual([]);
  });

  it('rolls everything back and forward again (dev/test only)', async () => {
    const down = await migrateDownAll(t.db);
    expect(down).toHaveLength(migrationNames().length);
    expect(await tables()).not.toContain('faro_meta');
    await migrateToLatest(t.db);
    expect(await tables()).toContain('faro_meta');
  });

  it('serializes concurrent migrators with an advisory lock', async () => {
    await migrateDownAll(t.db);
    const others = [createDb(t.url, { poolMax: 1 }), createDb(t.url, { poolMax: 1 })];
    try {
      const logs = await Promise.all([migrateToLatest(t.db), ...others.map(migrateToLatest)]);
      // Exactly one migrator applied the migrations; the others found nothing to do.
      expect(logs.filter((l) => l.length > 0)).toHaveLength(1);
    } finally {
      await Promise.all(others.map((d) => d.destroy()));
    }
  });
});
