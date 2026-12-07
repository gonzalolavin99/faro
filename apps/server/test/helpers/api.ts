import type { FastifyInstance, InjectOptions } from 'fastify';
import { buildApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/password.js';
import { createSession, SESSION_COOKIE } from '../../src/auth/sessions.js';
import { loadConfig } from '../../src/config.js';
import type { Db } from '../../src/db/index.js';
import { PgQueue } from '../../src/queue/index.js';

/** Cheap scrypt cost for test fixtures (production uses N=2^17). */
export const FAST_COST = { N: 1024, r: 8, p: 1 };

export function buildTestApp(
  url: string,
  db: Db,
  env: Record<string, string> = {},
): FastifyInstance {
  const config = loadConfig({
    FARO_DATABASE_URL: url,
    FARO_LOG_LEVEL: 'silent',
    FARO_PUBLIC_URL: 'https://faro.example',
    ...env,
  });
  return buildApp({ config, db, queue: new PgQueue(db) });
}

export async function createUser(
  db: Db,
  input: { email: string; name?: string; password?: string; isAdmin?: boolean },
): Promise<{ id: string; cookie: string }> {
  const u = await db
    .insertInto('users')
    .values({
      email: input.email,
      name: input.name ?? input.email.split('@')[0] ?? 'user',
      password_hash: await hashPassword(input.password ?? 'correct horse battery', FAST_COST),
      is_admin: input.isAdmin ?? false,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const s = await createSession(db, u.id, { idleMs: 3_600_000, maxMs: 86_400_000 });
  return { id: u.id, cookie: `${SESSION_COOKIE}=${s.id}` };
}

/** `app.inject` with a session cookie and the CSRF header on mutating requests. */
export function as(app: FastifyInstance, cookie: string | undefined) {
  return (opts: InjectOptions & { url: string }) =>
    app.inject({
      ...opts,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(opts.method && opts.method !== 'GET' ? { 'x-faro-csrf': '1' } : {}),
        ...opts.headers,
      },
    });
}

export function cookieFrom(res: { headers: Record<string, unknown> }): string {
  const set = res.headers['set-cookie'];
  const first = Array.isArray(set) ? String(set[0]) : String(set);
  return first.split(';')[0] ?? '';
}
