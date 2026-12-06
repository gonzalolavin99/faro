import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { Database } from './schema.js';

export type Db = Kysely<Database>;

export interface PoolOptions {
  poolMax?: number;
  onIdleError?: (err: Error) => void;
}

export function createPool(url: string, options: PoolOptions = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: options.poolMax ?? 10,
    application_name: 'faro',
  });
  // An idle client can fail (database restart, failover, admin termination). pg discards it, but
  // an 'error' event without a listener would crash the process.
  pool.on('error', (err) => {
    options.onIdleError?.(err);
  });
  return pool;
}

export function createDb(url: string, options: PoolOptions = {}): Db {
  const pool = createPool(url, options);
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

export type { Database } from './schema.js';
