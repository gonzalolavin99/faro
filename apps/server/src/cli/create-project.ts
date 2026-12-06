import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../config.js';
import { createDb } from '../db/index.js';
import { migrateToLatest } from '../db/migrate.js';
import { loadDotEnv } from '../env-file.js';
import { createProject } from '../projects.js';

/** `npm run project:create -- --slug shop --name "Shop" [--origin https://shop.example] [--root /srv/app]` */
const { values } = parseArgs({
  options: {
    slug: { type: 'string' },
    name: { type: 'string' },
    origin: { type: 'string', multiple: true },
    root: { type: 'string', multiple: true },
  },
});

try {
  loadDotEnv();
  const config = loadConfig();
  if (!values.slug) throw new Error('--slug is required');
  const db = createDb(config.databaseUrl, { poolMax: 1 });
  try {
    await migrateToLatest(db);
    const settings = {
      ...(values.origin ? { allowedOrigins: values.origin } : {}),
      ...(values.root ? { roots: values.root } : {}),
    };
    const p = await createProject(db, {
      slug: values.slug,
      name: values.name ?? values.slug,
      settings,
    });
    const base = new URL(config.publicUrl ?? `http://localhost:${String(config.port)}`);
    base.username = p.publicKey;
    base.pathname = `${base.pathname.replace(/\/$/, '')}/${p.id}`;
    process.stdout.write(
      `Project "${values.slug}" created (id ${p.id}).\n\nFARO_DSN=${base.toString()}\n`,
    );
  } finally {
    await db.destroy();
  }
} catch (err) {
  process.stderr.write(`${err instanceof ConfigError ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
