import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../src/auth/password.js';
import { createSession, hashSessionId, lookupSession } from '../src/auth/sessions.js';
import { authenticateApiToken } from '../src/auth/tokens.js';
import { generateApiToken } from '../src/projects.js';
import { as, buildTestApp, cookieFrom, createUser, FAST_COST } from './helpers/api.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

const paths = (r: { json: () => unknown }) =>
  (r.json() as ErrorBody).error.details.map((d) => d.path).sort();

interface ErrorBody {
  error: { code: string; message: string; details: { path: string }[] };
}

describe('passwords', () => {
  it('hashes with a per-user salt and verifies', async () => {
    const a = await hashPassword('correct horse battery', FAST_COST);
    const b = await hashPassword('correct horse battery', FAST_COST);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^scrypt\$1024\$8\$1\$/);
    expect(await verifyPassword('correct horse battery', a)).toBe(true);
    expect(await verifyPassword('correct horse batterz', a)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });

  it('normalizes unicode (NFKC) before hashing', async () => {
    const h = await hashPassword('ﬁancé-password', FAST_COST);
    expect(await verifyPassword('fiancé-password', h)).toBe(true);
  });
});

describe.skipIf(!hasTestDb)('auth API', () => {
  let t: TestDatabase;
  let app: FastifyInstance;
  beforeAll(async () => {
    t = await createTestDatabase();
    app = buildTestApp(t.url, t.db, { FARO_LOGIN_RATE_LIMIT_PER_MINUTE: '3' });
  });
  afterAll(async () => {
    await app.close();
    await t.drop();
  });

  const anon = () => as(app, undefined);

  it('first-run setup creates the admin once, then refuses', async () => {
    expect((await anon()({ url: '/api/v1/auth/setup' })).json()).toEqual({ setupRequired: true });
    const body = { email: 'Ada@Example.com', name: 'Ada', password: 'correct horse battery' };
    const results = await Promise.all([
      anon()({ method: 'POST', url: '/api/v1/auth/setup', payload: body }),
      anon()({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: { ...body, email: 'eve@example.com' },
      }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const created = results.find((r) => r.statusCode === 201)!;
    expect(created.headers['set-cookie']).toMatch(
      /faro_session=.+; Path=\/; HttpOnly; SameSite=Lax; Expires=.+; Secure/,
    );
    expect((await anon()({ url: '/api/v1/auth/setup' })).json()).toEqual({ setupRequired: false });

    const me = await as(app, cookieFrom(created))({ url: '/api/v1/auth/me' });
    expect(me.json()).toMatchObject({ user: { isAdmin: true }, projects: [] });
  });

  it('rejects weak passwords at setup with details', async () => {
    const t2 = await createTestDatabase();
    const app2 = buildTestApp(t2.url, t2.db);
    const r = await as(
      app2,
      undefined,
    )({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { email: 'not-an-email', name: '', password: 'short' },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json<ErrorBody>().error.code).toBe('invalid_request');
    expect(paths(r)).toEqual(['email', 'name', 'password']);
    await app2.close();
    await t2.drop();
  });

  it('logs in with a case-insensitive email and gives one generic error otherwise', async () => {
    await createUser(t.db, { email: 'bob@example.com', password: 'bob password 1' });
    await createUser(t.db, { email: 'carl@example.com', password: 'carl password 1' });
    await t.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('email', '=', 'carl@example.com')
      .execute();

    const ok = await anon()({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'BOB@example.com', password: 'bob password 1' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ user: Record<string, unknown> }>().user).toMatchObject({
      email: 'bob@example.com',
      isAdmin: false,
    });
    expect(ok.json<{ user: Record<string, unknown> }>().user).not.toHaveProperty('password_hash');

    for (const payload of [
      { email: 'bob@example.com', password: 'wrong password' },
      { email: 'nobody@example.com', password: 'whatever pw' },
      { email: 'carl@example.com', password: 'carl password 1' },
    ]) {
      const r = await anon()({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload,
        remoteAddress: '10.0.0.9',
      });
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual({
        error: { code: 'invalid_credentials', message: 'Email or password is incorrect' },
      });
    }
  });

  it('rate-limits login attempts per IP and email', async () => {
    const attempt = () =>
      anon()({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'bob@example.com', password: 'guess guess' },
        remoteAddress: '10.0.0.7',
      });
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await attempt()).statusCode);
    expect(codes).toEqual([401, 401, 401, 429]);
    const limited = await attempt();
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('requires the CSRF header on mutating requests', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'bob@example.com', password: 'x' },
    });
    expect(r.statusCode).toBe(403);
    expect(r.json<ErrorBody>().error.code).toBe('csrf');
  });

  it('logout deletes the session', async () => {
    const { cookie } = await createUser(t.db, { email: 'dan@example.com' });
    expect((await as(app, cookie)({ url: '/api/v1/auth/me' })).statusCode).toBe(200);
    const out = await as(app, cookie)({ method: 'POST', url: '/api/v1/auth/logout' });
    expect(out.statusCode).toBe(204);
    expect(out.headers['set-cookie']).toMatch(/faro_session=; .*Expires=Thu, 01 Jan 1970/);
    expect((await as(app, cookie)({ url: '/api/v1/auth/me' })).statusCode).toBe(401);
  });

  it('changing the password logs out other sessions', async () => {
    const { id, cookie } = await createUser(t.db, {
      email: 'eva@example.com',
      password: 'old password 1',
    });
    const other = await createSession(t.db, id, { idleMs: 3_600_000, maxMs: 86_400_000 });
    const bad = await as(
      app,
      cookie,
    )({
      method: 'POST',
      url: '/api/v1/auth/password',
      payload: { currentPassword: 'nope', newPassword: 'new password 1' },
    });
    expect(bad.statusCode).toBe(400);
    const r = await as(
      app,
      cookie,
    )({
      method: 'POST',
      url: '/api/v1/auth/password',
      payload: { currentPassword: 'old password 1', newPassword: 'new password 1' },
    });
    expect(r.statusCode).toBe(204);
    expect((await as(app, `faro_session=${other.id}`)({ url: '/api/v1/auth/me' })).statusCode).toBe(
      401,
    );
    expect((await as(app, cookieFrom(r))({ url: '/api/v1/auth/me' })).statusCode).toBe(200);
    const login = await anon()({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'eva@example.com', password: 'new password 1' },
    });
    expect(login.statusCode).toBe(200);
  });

  it('API responses are never cached', async () => {
    const r = await anon()({ url: '/api/v1/auth/setup' });
    expect(r.headers['cache-control']).toBe('no-store');
  });
});

describe.skipIf(!hasTestDb)('sessions', () => {
  let t: TestDatabase;
  let userId: string;
  const policy = { idleMs: 60 * 60_000, maxMs: 3 * 60 * 60_000 };
  beforeAll(async () => {
    t = await createTestDatabase();
    userId = (await createUser(t.db, { email: 'sam@example.com' })).id;
  });
  afterAll(async () => {
    await t.drop();
  });

  it('stores only a hash of the session id', async () => {
    const s = await createSession(t.db, userId, policy);
    const rows = await t.db.selectFrom('sessions').select('id_hash').execute();
    expect(rows.some((r) => r.id_hash.equals(hashSessionId(s.id)))).toBe(true);
    expect(rows.some((r) => r.id_hash.toString('base64url') === s.id)).toBe(false);
  });

  it('enforces idle expiry, slides it with activity and caps it at the absolute maximum', async () => {
    const t0 = new Date('2026-01-01T00:00:00Z');
    const at = (min: number) => new Date(t0.getTime() + min * 60_000);
    const s = await createSession(t.db, userId, policy, t0);
    expect(s.expiresAt).toEqual(at(60));
    expect((await lookupSession(t.db, s.id, policy, at(30)))?.expiresAt).toEqual(at(90));
    expect((await lookupSession(t.db, s.id, policy, at(30.5)))?.refreshed).toBe(false); // < 1 min
    expect((await lookupSession(t.db, s.id, policy, at(85)))?.expiresAt).toEqual(at(145));
    expect((await lookupSession(t.db, s.id, policy, at(140)))?.expiresAt).toEqual(at(180)); // capped
    expect(await lookupSession(t.db, s.id, policy, at(180))).toBeNull();

    const idle = await createSession(t.db, userId, policy, t0);
    expect(await lookupSession(t.db, idle.id, policy, at(61))).toBeNull();
    expect(await lookupSession(t.db, 'x'.repeat(43), policy)).toBeNull();
    expect(await lookupSession(t.db, 'short', policy)).toBeNull();
  });
});

describe.skipIf(!hasTestDb)('API tokens', () => {
  let t: TestDatabase;
  let projectId: string;
  beforeAll(async () => {
    t = await createTestDatabase();
    projectId = (
      await t.db
        .insertInto('projects')
        .values({ slug: 'p', name: 'P' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  });
  afterAll(async () => {
    await t.drop();
  });

  const insertToken = async (scopes: string[], revoked = false) => {
    const { token, hash } = generateApiToken();
    await t.db
      .insertInto('api_tokens')
      .values({
        project_id: projectId,
        token_hash: hash,
        scopes,
        label: 'ci',
        revoked_at: revoked ? new Date() : null,
        created_by: null,
      })
      .execute();
    return token;
  };

  it('accepts a valid token with the scope and records its use', async () => {
    const token = await insertToken(['releases:write']);
    const auth = await authenticateApiToken(t.db, `Bearer ${token}`, 'releases:write');
    expect(auth).toMatchObject({ projectId, scopes: ['releases:write'] });
    const row = await t.db
      .selectFrom('api_tokens')
      .select('last_used_at')
      .where('id', '=', auth.tokenId)
      .executeTakeFirstOrThrow();
    expect(row.last_used_at).not.toBeNull();
  });

  it('rejects missing, malformed, unknown, revoked and under-scoped tokens', async () => {
    const reject = (header: string | undefined, scope = 'releases:write' as const) =>
      authenticateApiToken(t.db, header, scope).then(
        () => 'accepted',
        (e: unknown) => {
          const err = e as { status: number; code: string };
          return `${String(err.status)} ${err.code}`;
        },
      );
    expect(await reject(undefined)).toBe('401 unauthorized');
    expect(await reject('Bearer nope')).toBe('401 unauthorized');
    expect(await reject(`Bearer ${generateApiToken().token}`)).toBe('401 unauthorized');
    expect(await reject(`Bearer ${await insertToken(['releases:write'], true)}`)).toBe(
      '401 unauthorized',
    );
    expect(await reject(`Bearer ${await insertToken(['project:read'])}`)).toBe(
      '403 insufficient_scope',
    );
  });

  it('rejects a public ingest key with an explanatory code', async () => {
    const e = await authenticateApiToken(
      t.db,
      'Bearer fpk_abcdefghijklmnopqrstuvwx',
      'releases:write',
    ).catch((err: unknown) => err);
    expect(e).toMatchObject({ status: 401, code: 'wrong_key_type' });
  });
});
