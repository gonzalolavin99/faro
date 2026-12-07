import type { FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { SessionUser } from '../auth/sessions.js';
import { authenticateApiToken, type TokenScope } from '../auth/tokens.js';
import type { Database, MemberRole } from '../db/schema.js';
import { ApiError, forbidden, notFound, unauthorized } from '../http-error.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** The logged-in user, resolved from the session cookie (null when anonymous). */
    user: SessionUser | null;
  }
}

/** Validate input with Zod; failures become `400 invalid_request` listing every problem. */
export function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new ApiError(
    400,
    'invalid_request',
    'The request is invalid',
    r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  );
}

export const idParam = z.string().regex(/^[1-9][0-9]{0,18}$/, 'must be an id');

export function requireUser(req: FastifyRequest): SessionUser {
  if (!req.user) throw unauthorized();
  return req.user;
}

export function requireAdmin(req: FastifyRequest): SessionUser {
  const user = requireUser(req);
  if (!user.isAdmin) throw forbidden();
  return user;
}

export type Access = 'read' | 'manage';

/**
 * Authorization for one project. Admins can do everything; owners manage; members read.
 * Non-members get 404 (not 403) so project ids cannot be probed.
 */
export async function requireProject(
  db: Kysely<Database>,
  req: FastifyRequest,
  projectId: string,
  access: Access,
): Promise<{ user: SessionUser; role: MemberRole | 'admin' }> {
  const user = requireUser(req);
  const id = parse(idParam, projectId);
  const row = await db
    .selectFrom('projects as p')
    .leftJoin('project_members as m', (j) =>
      j.onRef('m.project_id', '=', 'p.id').on('m.user_id', '=', user.id),
    )
    .select(['p.id', 'm.role'])
    .where('p.id', '=', id)
    .executeTakeFirst();
  if (!row) throw notFound('Project');
  if (user.isAdmin) return { user, role: 'admin' };
  if (row.role === null) throw notFound('Project');
  if (access === 'manage' && row.role !== 'owner') throw forbidden();
  return { user, role: row.role };
}

/** Who is acting: a dashboard user, or a project's secret API token (CI). */
export type Actor = { kind: 'user'; user: SessionUser } | { kind: 'token'; tokenId: string };

/**
 * Accept either a secret API token with `scope` (CI, CLI) or a session with `access`. A token
 * for another project gets the same 404 as an unknown project.
 */
export async function requireProjectOrToken(
  db: Kysely<Database>,
  req: FastifyRequest,
  projectId: string,
  need: { access: Access; scope: TokenScope },
): Promise<Actor> {
  if (req.headers.authorization !== undefined) {
    const id = parse(idParam, projectId);
    const t = await authenticateApiToken(db, req.headers.authorization, need.scope);
    if (t.projectId !== id) throw notFound('Project');
    return { kind: 'token', tokenId: t.tokenId };
  }
  const { user } = await requireProject(db, req, projectId, need.access);
  return { kind: 'user', user };
}

export const actorUserId = (a: Actor): string | null => (a.kind === 'user' ? a.user.id : null);

export interface AuditEntry {
  userId: string | null;
  projectId?: string | null;
  action: string;
  target?: string | null;
  details?: Record<string, unknown>;
}

/** Append to the audit log (in the caller's transaction when given one). */
export async function audit(db: Kysely<Database>, e: AuditEntry): Promise<void> {
  await db
    .insertInto('audit_log')
    .values({
      user_id: e.userId,
      project_id: e.projectId ?? null,
      action: e.action,
      target: e.target ?? null,
      details: JSON.stringify(e.details ?? {}),
    })
    .execute();
}

/** `https://<key>@host[/prefix]/<projectId>`, when the server knows its public URL. */
export function dsnFor(
  publicUrl: string | undefined,
  key: string,
  projectId: string,
): string | null {
  if (!publicUrl) return null;
  const u = new URL(publicUrl);
  const prefix = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${key}@${u.host}${prefix}/${projectId}`;
}

/** Postgres unique violation, e.g. a duplicate email or slug. */
export const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
