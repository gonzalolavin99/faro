import { createHash, randomBytes } from 'node:crypto';
import type { Transaction } from 'kysely';
import type { Db } from './db/index.js';
import type { Database, ProjectSettings } from './db/schema.js';

/** Public ingest keys are identifiers embedded in apps, not secrets (ADR 0004). */
export function generatePublicKey(): string {
  return `fpk_${randomBytes(18).toString('base64url')}`;
}

/** Secret API tokens are shown once and stored as SHA-256 (ADR 0004). */
export function generateApiToken(): { token: string; hash: Buffer } {
  const token = `fat_${randomBytes(32).toString('base64url')}`;
  return { token, hash: hashApiToken(token) };
}

export function hashApiToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export async function createProject(
  db: Db,
  input: { slug: string; name: string; settings?: ProjectSettings },
  /** Runs in the same transaction (e.g. to add the owner and audit). */
  also?: (trx: Transaction<Database>, projectId: string) => Promise<void>,
): Promise<{ id: string; publicKey: string }> {
  return db.transaction().execute(async (trx) => {
    const p = await trx
      .insertInto('projects')
      .values({
        slug: input.slug,
        name: input.name,
        settings: JSON.stringify(input.settings ?? {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const publicKey = generatePublicKey();
    await trx
      .insertInto('project_keys')
      .values({ project_id: p.id, public_key: publicKey, label: 'default' })
      .execute();
    await also?.(trx, p.id);
    return { id: p.id, publicKey };
  });
}
