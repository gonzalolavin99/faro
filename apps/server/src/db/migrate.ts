import { sql, type Kysely } from 'kysely';
import { Migrator, type MigrationResultSet } from 'kysely/migration';
import { migrations } from '../migrations/index.js';

/** Arbitrary constant: serializes migrations across concurrently booting instances. */
const MIGRATION_LOCK_ID = 7_301_984_221;

function migrator(db: Kysely<unknown>): Migrator {
  return new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(migrations) },
    migrationTableName: 'faro_migrations',
    migrationLockTableName: 'faro_migrations_lock',
  });
}

function unwrap(result: MigrationResultSet): string[] {
  if (result.error) {
    throw result.error instanceof Error
      ? result.error
      : new Error(`migration failed: ${JSON.stringify(result.error)}`);
  }
  return (result.results ?? []).map((r) => `${r.direction} ${r.migrationName}: ${r.status}`);
}

/** Apply all pending migrations under a Postgres advisory lock. Returns a log of what ran. */
export async function migrateToLatest<DB>(db: Kysely<DB>): Promise<string[]> {
  return db.connection().execute(async (conn) => {
    await sql`SELECT pg_advisory_lock(${MIGRATION_LOCK_ID})`.execute(conn);
    try {
      return unwrap(await migrator(conn as unknown as Kysely<unknown>).migrateToLatest());
    } finally {
      await sql`SELECT pg_advisory_unlock(${MIGRATION_LOCK_ID})`.execute(conn);
    }
  });
}

/** Roll back every migration. Development and tests only. */
export async function migrateDownAll<DB>(db: Kysely<DB>): Promise<string[]> {
  const m = migrator(db as unknown as Kysely<unknown>);
  const log: string[] = [];
  for (;;) {
    const step = unwrap(await m.migrateDown());
    if (step.length === 0) return log;
    log.push(...step);
  }
}

export const migrationNames = (): string[] => Object.keys(migrations).sort();
