import { timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/index.js';
import { ApiError } from '../http-error.js';
import { hashApiToken } from '../projects.js';

/** What a secret API token (`fat_…`, ADR 0004) can be allowed to do. */
export const TOKEN_SCOPES = ['releases:write', 'sourcemaps:write', 'project:read'] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

export interface TokenAuth {
  tokenId: string;
  projectId: string;
  scopes: readonly string[];
}

const TOKEN_RE = /^fat_[A-Za-z0-9_-]{43}$/;

/**
 * Authenticate `Authorization: Bearer fat_…` for a scope. Public ingest keys (`fpk_…`) are
 * rejected with a hint: they identify a project to the ingest endpoint and grant nothing else.
 */
export async function authenticateApiToken(
  db: Db,
  authorization: string | undefined,
  scope: TokenScope,
): Promise<TokenAuth> {
  const m = /^Bearer\s+(\S+)$/i.exec(authorization ?? '');
  const token = m?.[1];
  if (!token) throw new ApiError(401, 'unauthorized', 'Missing API token');
  if (token.startsWith('fpk_')) {
    throw new ApiError(
      401,
      'wrong_key_type',
      'This is a public ingest key; use a secret API token (fat_…) for this endpoint',
    );
  }
  if (!TOKEN_RE.test(token)) throw new ApiError(401, 'unauthorized', 'Invalid API token');
  const hash = hashApiToken(token);
  const row = await db
    .selectFrom('api_tokens')
    .select(['id', 'project_id', 'scopes', 'token_hash', 'revoked_at'])
    .where('token_hash', '=', hash)
    .executeTakeFirst();
  // The lookup is by hash (no timing oracle on the secret); compare again for defence in depth.
  if (!row || row.revoked_at !== null || !timingSafeEqual(row.token_hash, hash)) {
    throw new ApiError(401, 'unauthorized', 'Invalid API token');
  }
  if (!row.scopes.includes(scope)) {
    throw new ApiError(403, 'insufficient_scope', `This token lacks the ${scope} scope`);
  }
  // Best effort, at most once a minute per token.
  await db
    .updateTable('api_tokens')
    .set({ last_used_at: new Date() })
    .where('id', '=', row.id)
    .where((eb) =>
      eb.or([
        eb('last_used_at', 'is', null),
        eb('last_used_at', '<', new Date(Date.now() - 60_000)),
      ]),
    )
    .execute();
  return { tokenId: row.id, projectId: row.project_id, scopes: row.scopes };
}
