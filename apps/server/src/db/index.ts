import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './schema.js';

export type Db = Kysely<Database>;

export function createDb(url: string, options: { poolMax?: number } = {}): Db {
  const pool = new pg.Pool({
    connectionString: url,
    max: options.poolMax ?? 10,
    application_name: 'faro',
  });
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

export type { Database } from './schema.js';
