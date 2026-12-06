import { loadDotEnv } from './env-file.js';
import { ConfigError, loadConfig } from './config.js';
import { createDb } from './db/index.js';
import { migrateToLatest } from './db/migrate.js';

try {
  loadDotEnv();
  const config = loadConfig();
  const db = createDb(config.databaseUrl, { poolMax: 1 });
  try {
    const log = await migrateToLatest(db);
    process.stdout.write(log.length > 0 ? `${log.join('\n')}\n` : 'Database is up to date.\n');
  } finally {
    await db.destroy();
  }
} catch (err) {
  process.stderr.write(`${err instanceof ConfigError ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
