import type { Migration } from 'kysely/migration';
import * as m0001 from './0001_meta.js';
import * as m0002 from './0002_core.js';
import * as m0003 from './0003_auth.js';
import * as m0004 from './0004_releases.js';
import * as m0005 from './0005_alerts.js';

/**
 * Ordered list of migrations. Imported statically (not read from disk) so the server works the
 * same from sources, from `dist/` and inside a bundled Docker image.
 * Rules: never edit a merged migration; production is forward-only (expand → migrate → contract).
 */
export const migrations: Record<string, Migration> = {
  '0001_meta': m0001,
  '0002_core': m0002,
  '0003_auth': m0003,
  '0004_releases': m0004,
  '0005_alerts': m0005,
};
