import type { FaroEvent } from '@faro/protocol';
import { sql } from 'kysely';
import type { Db } from '../db/index.js';
import type { Symbolicator } from '../sourcemaps/symbolicate.js';

export const REPROCESS_JOB_KIND = 'sourcemaps.reprocess';

export interface ReprocessJobPayload {
  projectId: string;
  release: string;
  /** ISO time: events received since then are re-symbolicated. */
  since: string;
}

const PAGE = 200;
/** Upper bound per job: a release with a huge backlog is only partly re-processed. */
const MAX_EVENTS = 20_000;

/**
 * Re-symbolicate a release's recent events after its source maps were uploaded (PLAN §7.2).
 * Only the stored payload changes: an event never moves to another issue (the fingerprint is
 * fixed at first processing, a documented trade-off). Idempotent.
 */
export async function reprocessRelease(
  db: Db,
  symbolicator: Symbolicator,
  p: ReprocessJobPayload,
): Promise<{ scanned: number; updated: number }> {
  symbolicator.invalidate(p.projectId, p.release);
  let scanned = 0;
  let updated = 0;
  let cursor: { receivedAt: Date; id: string } | undefined;
  while (scanned < MAX_EVENTS) {
    const after = cursor;
    const rows = await db
      .selectFrom('events')
      .select(['id', 'received_at', 'payload'])
      .where('project_id', '=', p.projectId)
      .where('release', '=', p.release)
      .where('received_at', '>=', new Date(p.since))
      .$if(after !== undefined, (q) =>
        q.where(
          sql<boolean>`(received_at, id) > (${after?.receivedAt ?? null}, ${after?.id ?? null})`,
        ),
      )
      .orderBy('received_at')
      .orderBy('id')
      .limit(PAGE)
      .execute();
    if (rows.length === 0) break;
    for (const row of rows) {
      const before = row.payload as FaroEvent;
      const after = await symbolicator.symbolicate(p.projectId, before);
      if (after !== before && JSON.stringify(after) !== JSON.stringify(before)) {
        await db
          .updateTable('events')
          .set({ payload: JSON.stringify(after) })
          .where('id', '=', row.id)
          .where('received_at', '=', row.received_at)
          .execute();
        updated++;
      }
    }
    scanned += rows.length;
    const last = rows.at(-1);
    if (!last || rows.length < PAGE) break;
    cursor = { receivedAt: last.received_at, id: last.id };
  }
  return { scanned, updated };
}
