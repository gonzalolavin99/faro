import type { Generated } from 'kysely';

/** Kysely table types. Extended by every migration that adds tables (FA-07+). */
export interface FaroMetaTable {
  key: string;
  value: string;
  updated_at: Generated<Date>;
}

export interface Database {
  faro_meta: FaroMetaTable;
}
