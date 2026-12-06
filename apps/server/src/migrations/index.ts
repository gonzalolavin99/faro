import type { Migration } from 'kysely/migration';
import * as m0001 from './0001_meta.js';

/**
 * Ordered list of migrations. Imported statically (not read from disk) so the server works the
 * same from sources, from `dist/` and inside a bundled Docker image.
 * Rules: never edit a merged migration; production is forward-only (expand → migrate → contract).
 */
export const migrations: Record<string, Migration> = {
  '0001_meta': m0001,
};
