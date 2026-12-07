import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/index.js';

export const SESSION_COOKIE = 'faro_session';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

export interface SessionPolicy {
  /** Logged out after this long without activity. */
  idleMs: number;
  /** Logged out this long after login, whatever the activity. */
  maxMs: number;
}

/** Session ids are 256 random bits; only their SHA-256 is stored. */
export const hashSessionId = (id: string): Buffer =>
  createHash('sha256').update(id, 'utf8').digest();

export async function createSession(
  db: Db,
  userId: string,
  policy: SessionPolicy,
  now = new Date(),
): Promise<{ id: string; expiresAt: Date }> {
  const id = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + Math.min(policy.idleMs, policy.maxMs));
  await db
    .insertInto('sessions')
    .values({
      id_hash: hashSessionId(id),
      user_id: userId,
      created_at: now,
      last_seen_at: now,
      expires_at: expiresAt,
    })
    .execute();
  return { id, expiresAt };
}

/** Activity refreshes the idle expiry at most once a minute (bounded writes). */
const TOUCH_EVERY_MS = 60_000;

/**
 * Resolve a session id to its user, enforcing idle and absolute expiry and disabled users.
 * Returns the new expiry when it moved (so the cookie can be refreshed).
 */
export async function lookupSession(
  db: Db,
  id: string,
  policy: SessionPolicy,
  now = new Date(),
): Promise<{ user: SessionUser; expiresAt: Date; refreshed: boolean } | null> {
  if (id.length !== 43) return null;
  const idHash = hashSessionId(id);
  const row = await db
    .selectFrom('sessions as s')
    .innerJoin('users as u', 'u.id', 's.user_id')
    .select([
      'u.id',
      'u.email',
      'u.name',
      'u.is_admin',
      'u.disabled_at',
      's.created_at',
      's.last_seen_at',
      's.expires_at',
    ])
    .where('s.id_hash', '=', idHash)
    .executeTakeFirst();
  if (!row || row.disabled_at !== null || row.expires_at <= now) return null;
  const user = { id: row.id, email: row.email, name: row.name, isAdmin: row.is_admin };
  if (now.getTime() - row.last_seen_at.getTime() < TOUCH_EVERY_MS) {
    return { user, expiresAt: row.expires_at, refreshed: false };
  }
  const expiresAt = new Date(
    Math.min(now.getTime() + policy.idleMs, row.created_at.getTime() + policy.maxMs),
  );
  await db
    .updateTable('sessions')
    .set({ last_seen_at: now, expires_at: expiresAt })
    .where('id_hash', '=', idHash)
    .execute();
  return { user, expiresAt, refreshed: true };
}

export async function deleteSession(db: Db, id: string): Promise<void> {
  await db.deleteFrom('sessions').where('id_hash', '=', hashSessionId(id)).execute();
}

/** Remove every expired session (run by the maintenance job, FA-21). */
export async function pruneSessions(db: Db, now = new Date()): Promise<number> {
  const r = await db.deleteFrom('sessions').where('expires_at', '<=', now).executeTakeFirst();
  return Number(r.numDeletedRows);
}
