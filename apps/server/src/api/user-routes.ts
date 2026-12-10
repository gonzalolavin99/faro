import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword } from '../auth/password.js';
import { ApiError, notFound } from '../http-error.js';
import { emailSchema, nameSchema, passwordSchema } from './auth-routes.js';
import type { ApiOptions } from './index.js';
import { audit, idParam, isUniqueViolation, parse, requireAdmin } from './shared.js';

export const createUserBody = z.object({
  email: emailSchema,
  name: nameSchema,
  password: passwordSchema,
  isAdmin: z.boolean().default(false),
});
export const updateUserBody = z
  .object({ name: nameSchema, isAdmin: z.boolean(), disabled: z.boolean() })
  .partial()
  .refine((b) => Object.keys(b).length > 0, { error: 'nothing to update' });

/** User administration: admins only. Self-hosted, so there is no public sign-up. */
export function userRoutes(app: FastifyInstance, { db }: ApiOptions): void {
  app.get('/users', async (req) => {
    requireAdmin(req);
    const rows = await db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'is_admin', 'created_at', 'disabled_at'])
      .orderBy('id')
      .execute();
    return {
      users: rows.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        isAdmin: u.is_admin,
        createdAt: u.created_at,
        disabledAt: u.disabled_at,
      })),
    };
  });

  app.post('/users', async (req, reply) => {
    const admin = requireAdmin(req);
    const body = parse(createUserBody, req.body);
    const passwordHash = await hashPassword(body.password);
    try {
      const user = await db.transaction().execute(async (trx) => {
        const u = await trx
          .insertInto('users')
          .values({
            email: body.email,
            name: body.name,
            password_hash: passwordHash,
            is_admin: body.isAdmin,
          })
          .returning(['id', 'email', 'name', 'is_admin'])
          .executeTakeFirstOrThrow();
        await audit(trx, {
          userId: admin.id,
          action: 'user.create',
          target: `user:${u.id}`,
          details: { isAdmin: u.is_admin },
        });
        return u;
      });
      return await reply
        .code(201)
        .send({ id: user.id, email: user.email, name: user.name, isAdmin: user.is_admin });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ApiError(409, 'email_taken', 'Email already in use');
      throw err;
    }
  });

  app.patch<{ Params: { userId: string } }>('/users/:userId', async (req) => {
    const admin = requireAdmin(req);
    const id = parse(idParam, req.params.userId);
    const body = parse(updateUserBody, req.body);
    if (id === admin.id && (body.isAdmin === false || body.disabled === true)) {
      throw new ApiError(400, 'cannot_modify_self', 'You cannot remove your own admin access');
    }
    return db.transaction().execute(async (trx) => {
      const u = await trx
        .updateTable('users')
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.isAdmin !== undefined ? { is_admin: body.isAdmin } : {}),
          ...(body.disabled !== undefined
            ? { disabled_at: body.disabled ? new Date() : null }
            : {}),
        })
        .where('id', '=', id)
        .returning(['id', 'email', 'name', 'is_admin', 'disabled_at'])
        .executeTakeFirst();
      if (!u) throw notFound('User');
      if (body.disabled === true)
        await trx.deleteFrom('sessions').where('user_id', '=', id).execute();
      await audit(trx, {
        userId: admin.id,
        action: 'user.update',
        target: `user:${id}`,
        details: body,
      });
      return {
        id: u.id,
        email: u.email,
        name: u.name,
        isAdmin: u.is_admin,
        disabledAt: u.disabled_at,
      };
    });
  });
}
