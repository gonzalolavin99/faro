import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { readCookie, clearedCookie, sessionCookie } from '../auth/cookies.js';
import {
  hashPassword,
  PASSWORD_MAX,
  PASSWORD_MIN,
  verifyDummyPassword,
  verifyPassword,
} from '../auth/password.js';
import { createSession, deleteSession, SESSION_COOKIE } from '../auth/sessions.js';
import { ApiError } from '../http-error.js';
import type { ApiOptions } from './index.js';
import { audit, parse, requireUser } from './shared.js';

export const emailSchema = z
  .email()
  .max(254)
  .transform((e) => e.toLowerCase());
export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN, `must be at least ${String(PASSWORD_MIN)} characters`)
  .max(PASSWORD_MAX);
export const nameSchema = z.string().trim().min(1).max(200);

export const loginBody = z.object({ email: emailSchema, password: z.string().max(PASSWORD_MAX) });
export const setupBody = z.object({
  email: emailSchema,
  name: nameSchema,
  password: passwordSchema,
});
export const passwordBody = z.object({
  currentPassword: z.string().max(PASSWORD_MAX),
  newPassword: passwordSchema,
});

/** Serializes first-run setup so two concurrent requests cannot both create an admin. */
const SETUP_LOCK = 0x6661726f_02; // "faro" + 2

export function authRoutes(app: FastifyInstance, opts: ApiOptions): void {
  const { db, config } = opts;
  const policy = { idleMs: config.sessionIdleMs, maxMs: config.sessionMaxMs };

  const startSession = async (userId: string) => {
    const s = await createSession(db, userId, policy);
    return sessionCookie(SESSION_COOKIE, s.id, {
      expires: s.expiresAt,
      secure: config.cookieSecure,
    });
  };

  app.get('/auth/setup', async () => {
    const any = await db.selectFrom('users').select('id').limit(1).executeTakeFirst();
    return { setupRequired: any === undefined };
  });

  app.post('/auth/setup', async (req, reply) => {
    const body = parse(setupBody, req.body);
    const passwordHash = await hashPassword(body.password);
    const user = await db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(${SETUP_LOCK})`.execute(trx);
      const any = await trx.selectFrom('users').select('id').limit(1).executeTakeFirst();
      if (any) throw new ApiError(409, 'already_set_up', 'This server already has users');
      const u = await trx
        .insertInto('users')
        .values({ email: body.email, name: body.name, password_hash: passwordHash, is_admin: true })
        .returning(['id', 'email', 'name'])
        .executeTakeFirstOrThrow();
      await audit(trx, { userId: u.id, action: 'auth.setup', target: `user:${u.id}` });
      return u;
    });
    reply.header('set-cookie', await startSession(user.id));
    return reply.code(201).send({ user: { ...user, isAdmin: true } });
  });

  app.post('/auth/login', async (req, reply) => {
    const body = parse(loginBody, req.body);
    // Per IP+email (guessing one account) and per IP (spraying many).
    const perMinute = config.loginRateLimitPerMinute;
    for (const [key, limit] of [
      [`login:${req.ip}:${body.email}`, perMinute],
      [`login:${req.ip}`, perMinute * 4],
    ] as const) {
      const r = await opts.rateLimiter.take(key, 1, limit);
      if (!r.ok) {
        reply.header('retry-after', String(r.retryAfterS));
        throw new ApiError(429, 'rate_limited', 'Too many login attempts; try again later');
      }
    }
    const user = await db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'is_admin', 'password_hash', 'disabled_at'])
      .where('email', '=', body.email)
      .executeTakeFirst();
    const ok = user
      ? await verifyPassword(body.password, user.password_hash)
      : await verifyDummyPassword(body.password);
    // One generic answer for unknown email, wrong password and disabled account.
    if (!user || !ok || user.disabled_at !== null) {
      throw new ApiError(401, 'invalid_credentials', 'Email or password is incorrect');
    }
    reply.header('set-cookie', await startSession(user.id));
    return { user: { id: user.id, email: user.email, name: user.name, isAdmin: user.is_admin } };
  });

  app.post('/auth/logout', async (req, reply) => {
    const id = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (id) await deleteSession(db, id);
    reply.header('set-cookie', clearedCookie(SESSION_COOKIE, config.cookieSecure));
    return reply.code(204).send();
  });

  app.get('/auth/me', async (req) => {
    const user = requireUser(req);
    const projects = await db
      .selectFrom('projects as p')
      .leftJoin('project_members as m', (j) =>
        j.onRef('m.project_id', '=', 'p.id').on('m.user_id', '=', user.id),
      )
      .select(['p.id', 'p.slug', 'p.name', 'm.role'])
      .$if(!user.isAdmin, (q) => q.where('m.user_id', 'is not', null))
      .orderBy('p.name')
      .execute();
    return {
      user,
      projects: projects.map((p) => ({ ...p, role: p.role ?? 'admin' })),
    };
  });

  /** Change your own password; every other session of yours is logged out. */
  app.post('/auth/password', async (req, reply) => {
    const user = requireUser(req);
    const body = parse(passwordBody, req.body);
    const row = await db
      .selectFrom('users')
      .select('password_hash')
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow();
    if (!(await verifyPassword(body.currentPassword, row.password_hash))) {
      throw new ApiError(400, 'invalid_credentials', 'Current password is incorrect');
    }
    const hash = await hashPassword(body.newPassword);
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable('users')
        .set({ password_hash: hash })
        .where('id', '=', user.id)
        .execute();
      await trx.deleteFrom('sessions').where('user_id', '=', user.id).execute();
      await audit(trx, {
        userId: user.id,
        action: 'user.password_change',
        target: `user:${user.id}`,
      });
    });
    reply.header('set-cookie', await startSession(user.id));
    return reply.code(204).send();
  });
}
