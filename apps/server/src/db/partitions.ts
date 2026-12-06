import { sql, type Kysely } from 'kysely';

const DAY_MS = 86_400_000;
const NAME = /^events_p(\d{4})(\d{2})(\d{2})$/;

/** UTC midnight of the given instant. */
export function utcDay(d: Date): Date {
  return new Date(Math.floor(d.getTime() / DAY_MS) * DAY_MS);
}

export function partitionName(day: Date): string {
  return `events_p${utcDay(day).toISOString().slice(0, 10).replaceAll('-', '')}`;
}

/**
 * Create daily `events` partitions for [from, from + days) in UTC. Idempotent and safe to run
 * concurrently (CREATE TABLE IF NOT EXISTS under a transaction-scoped advisory lock).
 * Returns the names of partitions that were created.
 */
export async function ensureEventPartitions<DB>(
  db: Kysely<DB>,
  from: Date,
  days: number,
): Promise<string[]> {
  const existing = new Set(await listEventPartitions(db));
  const wanted: Date[] = [];
  for (let i = 0; i < days; i++) {
    const day = new Date(utcDay(from).getTime() + i * DAY_MS);
    if (!existing.has(partitionName(day))) wanted.push(day);
  }
  if (wanted.length === 0) return [];

  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext('faro:event_partitions'))`.execute(trx);
    const created: string[] = [];
    for (const day of wanted) {
      const name = partitionName(day);
      const start = day.toISOString();
      const end = new Date(day.getTime() + DAY_MS).toISOString();
      const r = await sql<{ exists: boolean }>`
        SELECT to_regclass(${name}) IS NOT NULL AS exists`.execute(trx);
      if (r.rows[0]?.exists) continue;
      await sql`
        CREATE TABLE ${sql.table(name)} PARTITION OF events
        FOR VALUES FROM (${sql.lit(start)}) TO (${sql.lit(end)})`.execute(trx);
      created.push(name);
    }
    return created;
  });
}

/** Names of existing daily partitions of `events`, oldest first. */
export async function listEventPartitions<DB>(db: Kysely<DB>): Promise<string[]> {
  const r = await sql<{ name: string }>`
    SELECT c.relname AS name
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'events'
    ORDER BY c.relname`.execute(db);
  return r.rows.map((x) => x.name).filter((n) => NAME.test(n));
}

/** The UTC day a partition covers, parsed from its name. */
export function partitionDay(name: string): Date | undefined {
  const m = NAME.exec(name);
  return m ? new Date(`${m[1] ?? ''}-${m[2] ?? ''}-${m[3] ?? ''}T00:00:00Z`) : undefined;
}
