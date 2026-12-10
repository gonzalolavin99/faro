import type { FastifyInstance } from 'fastify';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import { TOKEN_SCOPES } from '../auth/tokens.js';
import type { Database, ProjectSettings } from '../db/schema.js';
import { ApiError, notFound } from '../http-error.js';
import { createProject, generateApiToken, generatePublicKey } from '../projects.js';
import { emailSchema, nameSchema } from './auth-routes.js';
import type { ApiOptions } from './index.js';
import {
  audit,
  dsnFor,
  idParam,
  isUniqueViolation,
  parse,
  requireAdmin,
  requireProject,
  requireUser,
} from './shared.js';

const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'lowercase letters, digits and -');
const labelSchema = z.string().trim().min(1).max(100);

/** Project settings, as edited through the API (ingest reads them through ProjectCache). */
export const settingsSchema = z
  .object({
    /** Browser origins allowed to send events; `*` allows any (not recommended). */
    allowedOrigins: z
      .array(
        z.union([
          z.literal('*'),
          z.url({ protocol: /^https?$/ }).transform((u) => new URL(u).origin),
        ]),
      )
      .max(50),
    sampleRate: z.number().min(0).max(1),
    rateLimitPerMinute: z.number().int().min(1).max(1_000_000),
    retentionDays: z.number().int().min(1).max(365),
    /** Path prefixes stripped from stack frames to make them project-relative. */
    roots: z.array(z.string().min(1).max(500)).max(20),
  })
  .partial()
  .strict();

export const createProjectBody = z.object({ slug: slugSchema, name: nameSchema });
/** PATCH semantics: given keys replace, `null` removes a setting, absent keys are kept. */
export const updateProjectBody = z
  .object({
    name: nameSchema.optional(),
    settings: z
      .record(z.string(), z.unknown())
      .optional()
      .transform((s, ctx) => {
        if (s === undefined) return undefined;
        const kept = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== null));
        const r = settingsSchema.safeParse(kept);
        if (!r.success) {
          // Paths are relative to `settings` already (Zod prefixes them in a transform).
          for (const i of r.error.issues) ctx.addIssue({ ...i });
          return z.NEVER;
        }
        return { set: r.data, remove: Object.keys(s).filter((k) => s[k] === null) };
      }),
  })
  .refine((b) => b.name !== undefined || b.settings !== undefined, { error: 'nothing to update' });
export const memberBody = z.object({ email: emailSchema, role: z.enum(['owner', 'member']) });
export const keyBody = z.object({ label: labelSchema.default('default') });
export const tokenBody = z.object({
  label: labelSchema,
  scopes: z
    .array(z.enum(TOKEN_SCOPES))
    .min(1)
    .transform((s) => [...new Set(s)]),
});
export const auditQuery = z.object({
  before: idParam.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

type P = { Params: { projectId: string } };

export function projectRoutes(app: FastifyInstance, opts: ApiOptions): void {
  const { db, config, projects: cache } = opts;
  const dsn = (key: string, projectId: string) => dsnFor(config.publicUrl, key, projectId);

  app.get('/projects', async (req) => {
    const user = requireUser(req);
    const rows = await db
      .selectFrom('projects as p')
      .leftJoin('project_members as m', (j) =>
        j.onRef('m.project_id', '=', 'p.id').on('m.user_id', '=', user.id),
      )
      .select(['p.id', 'p.slug', 'p.name', 'p.created_at', 'm.role'])
      .$if(!user.isAdmin, (q) => q.where('m.user_id', 'is not', null))
      .orderBy('p.name')
      .execute();
    return {
      projects: rows.map((p) => ({
        id: p.id,
        slug: p.slug,
        name: p.name,
        createdAt: p.created_at,
        role: p.role ?? 'admin',
      })),
    };
  });

  app.post('/projects', async (req, reply) => {
    const admin = requireAdmin(req);
    const body = parse(createProjectBody, req.body);
    try {
      const p = await createProject(db, body, async (trx, id) => {
        await trx
          .insertInto('project_members')
          .values({ project_id: id, user_id: admin.id, role: 'owner' })
          .execute();
        await audit(trx, {
          userId: admin.id,
          projectId: id,
          action: 'project.create',
          target: `project:${id}`,
          details: body,
        });
      });
      return await reply
        .code(201)
        .send({ id: p.id, ...body, publicKey: p.publicKey, dsn: dsn(p.publicKey, p.id) });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ApiError(409, 'slug_taken', 'Slug already in use');
      throw err;
    }
  });

  app.get<P>('/projects/:projectId', async (req) => {
    const { role } = await requireProject(db, req, req.params.projectId, 'read');
    const p = await db
      .selectFrom('projects')
      .select(['id', 'slug', 'name', 'settings', 'created_at'])
      .where('id', '=', req.params.projectId)
      .executeTakeFirstOrThrow();
    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      settings: p.settings,
      createdAt: p.created_at,
      role,
    };
  });

  app.patch<P>('/projects/:projectId', async (req) => {
    const { user } = await requireProject(db, req, req.params.projectId, 'manage');
    const body = parse(updateProjectBody, req.body);
    const id = req.params.projectId;
    const updated = await db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('projects')
        .select(['settings'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      let settings: ProjectSettings = current.settings;
      if (body.settings) {
        const next: Record<string, unknown> = { ...current.settings, ...body.settings.set };
        for (const k of body.settings.remove) Reflect.deleteProperty(next, k);
        settings = next;
      }
      const p = await trx
        .updateTable('projects')
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          settings: JSON.stringify(settings),
        })
        .where('id', '=', id)
        .returning(['id', 'slug', 'name', 'settings'])
        .executeTakeFirstOrThrow();
      await audit(trx, {
        userId: user.id,
        projectId: id,
        action: 'project.update',
        target: `project:${id}`,
        details: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.settings
            ? { settings: { set: body.settings.set, remove: body.settings.remove } }
            : {}),
        },
      });
      return p;
    });
    cache.invalidate(id);
    return updated;
  });

  // ---- members ----

  app.get<P>('/projects/:projectId/members', async (req) => {
    await requireProject(db, req, req.params.projectId, 'read');
    const rows = await db
      .selectFrom('project_members as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select(['u.id', 'u.email', 'u.name', 'm.role', 'm.created_at'])
      .where('m.project_id', '=', req.params.projectId)
      .orderBy('u.name')
      .execute();
    return {
      members: rows.map((m) => ({
        userId: m.id,
        email: m.email,
        name: m.name,
        role: m.role,
        addedAt: m.created_at,
      })),
    };
  });

  /** Add a member or change their role (by email). */
  app.post<P>('/projects/:projectId/members', async (req) => {
    const { user } = await requireProject(db, req, req.params.projectId, 'manage');
    const body = parse(memberBody, req.body);
    const id = req.params.projectId;
    return db.transaction().execute(async (trx) => {
      const target = await trx
        .selectFrom('users')
        .select(['id', 'email', 'name'])
        .where('email', '=', body.email)
        .where('disabled_at', 'is', null)
        .executeTakeFirst();
      if (!target) throw notFound('User');
      await lockMembers(trx, id);
      if (body.role === 'member') await ensureAnotherOwner(trx, id, target.id);
      await trx
        .insertInto('project_members')
        .values({ project_id: id, user_id: target.id, role: body.role })
        .onConflict((oc) => oc.columns(['project_id', 'user_id']).doUpdateSet({ role: body.role }))
        .execute();
      await audit(trx, {
        userId: user.id,
        projectId: id,
        action: 'member.set',
        target: `user:${target.id}`,
        details: { role: body.role },
      });
      return { userId: target.id, email: target.email, name: target.name, role: body.role };
    });
  });

  app.delete<{ Params: { projectId: string; userId: string } }>(
    '/projects/:projectId/members/:userId',
    async (req, reply) => {
      const { user } = await requireProject(db, req, req.params.projectId, 'manage');
      const id = req.params.projectId;
      const userId = parse(idParam, req.params.userId);
      await db.transaction().execute(async (trx) => {
        await lockMembers(trx, id);
        await ensureAnotherOwner(trx, id, userId);
        const r = await trx
          .deleteFrom('project_members')
          .where('project_id', '=', id)
          .where('user_id', '=', userId)
          .executeTakeFirst();
        if (r.numDeletedRows === 0n) throw notFound('Member');
        await audit(trx, {
          userId: user.id,
          projectId: id,
          action: 'member.remove',
          target: `user:${userId}`,
        });
      });
      return reply.code(204).send();
    },
  );

  // ---- public ingest keys ----

  app.get<P>('/projects/:projectId/keys', async (req) => {
    await requireProject(db, req, req.params.projectId, 'read');
    const rows = await db
      .selectFrom('project_keys')
      .select(['id', 'public_key', 'label', 'created_at', 'revoked_at'])
      .where('project_id', '=', req.params.projectId)
      .orderBy('id')
      .execute();
    return {
      keys: rows.map((k) => ({
        id: k.id,
        publicKey: k.public_key,
        label: k.label,
        createdAt: k.created_at,
        revokedAt: k.revoked_at,
        dsn: k.revoked_at ? null : dsn(k.public_key, req.params.projectId),
      })),
    };
  });

  app.post<P>('/projects/:projectId/keys', async (req, reply) => {
    const { user } = await requireProject(db, req, req.params.projectId, 'manage');
    const body = parse(keyBody, req.body ?? {});
    const id = req.params.projectId;
    const key = await db.transaction().execute(async (trx) => {
      const k = await trx
        .insertInto('project_keys')
        .values({ project_id: id, public_key: generatePublicKey(), label: body.label })
        .returning(['id', 'public_key', 'label', 'created_at'])
        .executeTakeFirstOrThrow();
      await audit(trx, {
        userId: user.id,
        projectId: id,
        action: 'key.create',
        target: `key:${k.id}`,
      });
      return k;
    });
    cache.invalidate(id);
    return reply.code(201).send({
      id: key.id,
      publicKey: key.public_key,
      label: key.label,
      createdAt: key.created_at,
      dsn: dsn(key.public_key, id),
    });
  });

  app.delete<{ Params: { projectId: string; keyId: string } }>(
    '/projects/:projectId/keys/:keyId',
    async (req, reply) => {
      const { user } = await requireProject(db, req, req.params.projectId, 'manage');
      const id = req.params.projectId;
      const keyId = parse(idParam, req.params.keyId);
      await revoke('project_keys', 'key', user.id, id, keyId);
      cache.invalidate(id);
      return reply.code(204).send();
    },
  );

  // ---- secret API tokens ----

  app.get<P>('/projects/:projectId/tokens', async (req) => {
    await requireProject(db, req, req.params.projectId, 'manage');
    const rows = await db
      .selectFrom('api_tokens as t')
      .leftJoin('users as u', 'u.id', 't.created_by')
      .select([
        't.id',
        't.label',
        't.scopes',
        't.created_at',
        't.last_used_at',
        't.revoked_at',
        'u.name as created_by',
      ])
      .where('t.project_id', '=', req.params.projectId)
      .orderBy('t.id')
      .execute();
    return {
      tokens: rows.map((t) => ({
        id: t.id,
        label: t.label,
        scopes: t.scopes,
        createdAt: t.created_at,
        createdBy: t.created_by,
        lastUsedAt: t.last_used_at,
        revokedAt: t.revoked_at,
      })),
    };
  });

  /** The token is returned once, here; only its hash is stored. */
  app.post<P>('/projects/:projectId/tokens', async (req, reply) => {
    const { user } = await requireProject(db, req, req.params.projectId, 'manage');
    const body = parse(tokenBody, req.body);
    const id = req.params.projectId;
    const { token, hash } = generateApiToken();
    const row = await db.transaction().execute(async (trx) => {
      const t = await trx
        .insertInto('api_tokens')
        .values({
          project_id: id,
          token_hash: hash,
          scopes: body.scopes,
          label: body.label,
          created_by: user.id,
        })
        .returning(['id', 'created_at'])
        .executeTakeFirstOrThrow();
      await audit(trx, {
        userId: user.id,
        projectId: id,
        action: 'token.create',
        target: `token:${t.id}`,
        details: { label: body.label, scopes: body.scopes },
      });
      return t;
    });
    return reply.code(201).send({
      id: row.id,
      label: body.label,
      scopes: body.scopes,
      createdAt: row.created_at,
      token,
    });
  });

  app.delete<{ Params: { projectId: string; tokenId: string } }>(
    '/projects/:projectId/tokens/:tokenId',
    async (req, reply) => {
      const { user } = await requireProject(db, req, req.params.projectId, 'manage');
      await revoke(
        'api_tokens',
        'token',
        user.id,
        req.params.projectId,
        parse(idParam, req.params.tokenId),
      );
      return reply.code(204).send();
    },
  );

  // ---- audit log ----

  app.get<P & { Querystring: unknown }>('/projects/:projectId/audit', async (req) => {
    await requireProject(db, req, req.params.projectId, 'manage');
    const q = parse(auditQuery, req.query);
    const rows = await db
      .selectFrom('audit_log as a')
      .leftJoin('users as u', 'u.id', 'a.user_id')
      .select([
        'a.id',
        'a.action',
        'a.target',
        'a.details',
        'a.created_at',
        'u.id as user_id',
        'u.name as user_name',
      ])
      .where('a.project_id', '=', req.params.projectId)
      .$if(q.before !== undefined, (qb) => qb.where('a.id', '<', q.before ?? '0'))
      .orderBy('a.id', 'desc')
      .limit(q.limit + 1)
      .execute();
    const page = rows.slice(0, q.limit);
    return {
      entries: page.map((a) => ({
        id: a.id,
        action: a.action,
        target: a.target,
        details: a.details,
        createdAt: a.created_at,
        user: a.user_id ? { id: a.user_id, name: a.user_name } : null,
      })),
      nextBefore: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  });

  // ---- helpers ----

  /** Idempotent revoke of a key or token belonging to the project. */
  async function revoke(
    table: 'project_keys' | 'api_tokens',
    kind: 'key' | 'token',
    userId: string,
    projectId: string,
    rowId: string,
  ): Promise<void> {
    await db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom(table)
        .select(['id', 'revoked_at'])
        .where('id', '=', rowId)
        .where('project_id', '=', projectId)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw notFound(kind === 'key' ? 'Key' : 'Token');
      if (row.revoked_at !== null) return;
      await trx
        .updateTable(table)
        .set({ revoked_at: new Date() })
        .where('id', '=', rowId)
        .execute();
      await audit(trx, { userId, projectId, action: `${kind}.revoke`, target: `${kind}:${rowId}` });
    });
  }
}

type Trx = Transaction<Database>;

/** Serialize membership changes of one project (so "last owner" checks cannot race). */
async function lockMembers(trx: Trx, projectId: string): Promise<void> {
  await trx.selectFrom('projects').select('id').where('id', '=', projectId).forUpdate().execute();
}

/** A project always keeps at least one owner. */
async function ensureAnotherOwner(
  trx: Trx,
  projectId: string,
  leavingUserId: string,
): Promise<void> {
  const other = await trx
    .selectFrom('project_members')
    .select('user_id')
    .where('project_id', '=', projectId)
    .where('role', '=', 'owner')
    .where('user_id', '!=', leavingUserId)
    .limit(1)
    .executeTakeFirst();
  if (!other) {
    const isOwner = await trx
      .selectFrom('project_members')
      .select('user_id')
      .where('project_id', '=', projectId)
      .where('user_id', '=', leavingUserId)
      .where('role', '=', 'owner')
      .executeTakeFirst();
    if (isOwner) throw new ApiError(409, 'last_owner', 'A project needs at least one owner');
  }
}
