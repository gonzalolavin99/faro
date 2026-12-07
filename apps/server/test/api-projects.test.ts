import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateApiToken } from '../src/auth/tokens.js';
import { as, buildTestApp, createUser } from './helpers/api.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

const paths = (r: { json: () => unknown }) =>
  (r.json() as ErrorBody).error.details.map((d) => d.path).sort();

interface ErrorBody {
  error: { code: string; message: string; details: { path: string }[] };
}

type Actor = 'anon' | 'outsider' | 'member' | 'owner' | 'admin';
const ACTORS: Actor[] = ['anon', 'outsider', 'member', 'owner', 'admin'];

describe.skipIf(!hasTestDb)('projects API', () => {
  let t: TestDatabase;
  let app: FastifyInstance;
  const cookies = {} as Record<Actor, string | undefined>;
  const ids = {} as Record<Actor, string>;
  let projectId: string;

  beforeAll(async () => {
    t = await createTestDatabase();
    app = buildTestApp(t.url, t.db);
    for (const a of ACTORS.filter((x) => x !== 'anon')) {
      const u = await createUser(t.db, { email: `${a}@example.com`, isAdmin: a === 'admin' });
      cookies[a] = u.cookie;
      ids[a] = u.id;
    }
    const r = await as(
      app,
      cookies.admin,
    )({ method: 'POST', url: '/api/v1/projects', payload: { slug: 'shop', name: 'Shop' } });
    expect(r.statusCode).toBe(201);
    projectId = r.json<{ id: string }>().id;
    for (const [email, role] of [
      ['owner@example.com', 'owner'],
      ['member@example.com', 'member'],
    ]) {
      const m = await as(
        app,
        cookies.admin,
      )({ method: 'POST', url: `/api/v1/projects/${projectId}/members`, payload: { email, role } });
      expect(m.statusCode).toBe(200);
    }
  });
  afterAll(async () => {
    await app.close();
    await t.drop();
  });

  describe('permission matrix', () => {
    // [method, url, body, expected status per actor: anon, outsider, member, owner, admin]
    const P = () => `/api/v1/projects/${projectId}`;
    const cases: [string, () => string, unknown, number[]][] = [
      ['GET', () => '/api/v1/projects', undefined, [401, 200, 200, 200, 200]],
      ['POST', () => '/api/v1/projects', { slug: 'x', name: 'X' }, [401, 403, 403, 403, -1]],
      ['GET', () => '/api/v1/users', undefined, [401, 403, 403, 403, 200]],
      [
        'POST',
        () => '/api/v1/users',
        { email: 'n@example.com', name: 'N', password: 'long enough 1' },
        [401, 403, 403, 403, -1],
      ],
      ['GET', P, undefined, [401, 404, 200, 200, 200]],
      ['PATCH', P, { name: 'Shop 2' }, [401, 404, 403, 200, 200]],
      ['GET', () => `${P()}/members`, undefined, [401, 404, 200, 200, 200]],
      [
        'POST',
        () => `${P()}/members`,
        { email: 'outsider@example.com', role: 'member' },
        [401, 404, 403, -1, -1],
      ],
      ['DELETE', () => `${P()}/members/${ids.member}`, undefined, [401, 404, 403, -1, -1]],
      ['GET', () => `${P()}/keys`, undefined, [401, 404, 200, 200, 200]],
      ['POST', () => `${P()}/keys`, { label: 'web' }, [401, 404, 403, 201, 201]],
      ['DELETE', () => `${P()}/keys/999999`, undefined, [401, 404, 403, 404, 404]],
      ['GET', () => `${P()}/tokens`, undefined, [401, 404, 403, 200, 200]],
      [
        'POST',
        () => `${P()}/tokens`,
        { label: 'ci', scopes: ['releases:write'] },
        [401, 404, 403, 201, 201],
      ],
      ['DELETE', () => `${P()}/tokens/999999`, undefined, [401, 404, 403, 404, 404]],
      ['GET', () => `${P()}/audit`, undefined, [401, 404, 403, 200, 200]],
      ['GET', () => '/api/v1/projects/999999', undefined, [401, 404, 404, 404, 404]],
    ];
    for (const [method, url, body, expected] of cases) {
      for (const [i, actor] of ACTORS.entries()) {
        const want = expected[i]!;
        if (want === -1) continue; // state-changing successes are covered by functional tests below
        it(`${method} ${url().replace(/\/\d+/g, '/:id')} as ${actor} → ${String(want)}`, async () => {
          const r = await as(
            app,
            cookies[actor],
          )({
            method: method,
            url: url(),
            ...(body !== undefined ? { payload: body as object } : {}),
          });
          expect(r.statusCode, r.body).toBe(want);
        });
      }
    }
  });

  it('lists only the projects a user belongs to (admins see all)', async () => {
    const names = async (a: Actor) =>
      (await as(app, cookies[a])({ url: '/api/v1/projects' })).json<{
        projects: { slug: string; role: string }[];
      }>().projects;
    expect(await names('outsider')).toEqual([]);
    expect(await names('member')).toEqual([
      expect.objectContaining({ slug: 'shop', role: 'member' }),
    ]);
    expect(await names('owner')).toEqual([
      expect.objectContaining({ slug: 'shop', role: 'owner' }),
    ]);
    expect((await names('admin')).map((p) => p.slug)).toContain('shop');
  });

  it('creates projects with a default key, a DSN and the creator as owner; slugs are unique', async () => {
    const r = await as(
      app,
      cookies.admin,
    )({ method: 'POST', url: '/api/v1/projects', payload: { slug: 'api', name: 'API' } });
    expect(r.statusCode).toBe(201);
    const p = r.json<{ id: string; publicKey: string; dsn: string }>();
    expect(p.dsn).toBe(`https://${p.publicKey}@faro.example/${p.id}`);
    const members = await as(app, cookies.admin)({ url: `/api/v1/projects/${p.id}/members` });
    expect(members.json()).toMatchObject({
      members: [{ email: 'admin@example.com', role: 'owner' }],
    });
    const dup = await as(
      app,
      cookies.admin,
    )({ method: 'POST', url: '/api/v1/projects', payload: { slug: 'api', name: 'Again' } });
    expect(dup.statusCode).toBe(409);
    expect(dup.json<ErrorBody>().error.code).toBe('slug_taken');
  });

  it('updates settings with PATCH semantics and validates them', async () => {
    const patch = (payload: object) =>
      as(app, cookies.owner)({ method: 'PATCH', url: `/api/v1/projects/${projectId}`, payload });
    let r = await patch({
      settings: { allowedOrigins: ['https://shop.example/path', '*'], sampleRate: 0.5 },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json<{ settings: unknown }>().settings).toEqual({
      allowedOrigins: ['https://shop.example', '*'],
      sampleRate: 0.5,
    });
    r = await patch({ settings: { sampleRate: null, retentionDays: 14 } });
    expect(r.json<{ settings: unknown }>().settings).toEqual({
      allowedOrigins: ['https://shop.example', '*'],
      retentionDays: 14,
    });
    r = await patch({ settings: { sampleRate: 2, unknownKey: true, allowedOrigins: ['ftp://x'] } });
    expect(r.statusCode).toBe(400);
    expect(paths(r)).toEqual(['settings', 'settings.allowedOrigins.0', 'settings.sampleRate']);
    expect((await patch({})).statusCode).toBe(400);
  });

  it('keeps at least one owner', async () => {
    const r = await as(
      app,
      cookies.admin,
    )({ method: 'POST', url: '/api/v1/projects', payload: { slug: 'solo', name: 'Solo' } });
    const id = r.json<{ id: string }>().id;
    const demote = await as(
      app,
      cookies.admin,
    )({
      method: 'POST',
      url: `/api/v1/projects/${id}/members`,
      payload: { email: 'admin@example.com', role: 'member' },
    });
    expect(demote.statusCode).toBe(409);
    expect(demote.json<ErrorBody>().error.code).toBe('last_owner');
    const remove = await as(
      app,
      cookies.admin,
    )({ method: 'DELETE', url: `/api/v1/projects/${id}/members/${ids.admin}` });
    expect(remove.statusCode).toBe(409);
    await as(
      app,
      cookies.admin,
    )({
      method: 'POST',
      url: `/api/v1/projects/${id}/members`,
      payload: { email: 'owner@example.com', role: 'owner' },
    });
    const now = await as(
      app,
      cookies.admin,
    )({ method: 'DELETE', url: `/api/v1/projects/${id}/members/${ids.admin}` });
    expect(now.statusCode).toBe(204);
  });

  it('adding a member needs an existing, active user', async () => {
    const r = await as(
      app,
      cookies.owner,
    )({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/members`,
      payload: { email: 'ghost@example.com', role: 'member' },
    });
    expect(r.statusCode).toBe(404);
  });

  it('revoking a public key stops ingest immediately on this node', async () => {
    const created = await as(
      app,
      cookies.owner,
    )({ method: 'POST', url: `/api/v1/projects/${projectId}/keys`, payload: { label: 'mobile' } });
    const key = created.json<{ id: string; publicKey: string }>();
    const send = () =>
      app.inject({
        method: 'POST',
        url: `/api/${projectId}/events`,
        headers: { 'content-type': 'application/json', 'x-faro-key': key.publicKey },
        payload: [
          {
            eventId: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            level: 'error',
            platform: 'node',
            message: 'hi',
            sdk: { name: 'test', version: '0' },
            v: 1,
          },
        ],
      });
    expect((await send()).statusCode).toBe(202);
    const del = await as(
      app,
      cookies.owner,
    )({ method: 'DELETE', url: `/api/v1/projects/${projectId}/keys/${key.id}` });
    expect(del.statusCode).toBe(204);
    expect((await send()).statusCode).toBe(401);
    // idempotent
    expect(
      (
        await as(
          app,
          cookies.owner,
        )({ method: 'DELETE', url: `/api/v1/projects/${projectId}/keys/${key.id}` })
      ).statusCode,
    ).toBe(204);
    const keys = await as(app, cookies.member)({ url: `/api/v1/projects/${projectId}/keys` });
    expect(
      keys.json<{ keys: { id: string }[] }>().keys.find((k: { id: string }) => k.id === key.id),
    ).toMatchObject({ dsn: null, revokedAt: expect.stringMatching(/^\d{4}-/) as unknown });
  });

  it('shows a token once, never lists it, and revocation disables it', async () => {
    const r = await as(
      app,
      cookies.owner,
    )({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/tokens`,
      payload: { label: 'github actions', scopes: ['releases:write', 'releases:write'] },
    });
    const created = r.json<{ id: string; token: string; scopes: string[] }>();
    expect(created.token).toMatch(/^fat_/);
    expect(created.scopes).toEqual(['releases:write']);
    const list = await as(app, cookies.owner)({ url: `/api/v1/projects/${projectId}/tokens` });
    expect(list.body).not.toContain(created.token);
    expect(
      list
        .json<{ tokens: { id: string }[] }>()
        .tokens.find((x: { id: string }) => x.id === created.id),
    ).toMatchObject({
      createdBy: 'owner',
    });
    await expect(
      authenticateApiToken(t.db, `Bearer ${created.token}`, 'releases:write'),
    ).resolves.toMatchObject({ projectId });
    await as(
      app,
      cookies.owner,
    )({ method: 'DELETE', url: `/api/v1/projects/${projectId}/tokens/${created.id}` });
    await expect(
      authenticateApiToken(t.db, `Bearer ${created.token}`, 'releases:write'),
    ).rejects.toMatchObject({ status: 401 });
    const bad = await as(
      app,
      cookies.owner,
    )({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/tokens`,
      payload: { label: 'x', scopes: ['admin'] },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('records administrative actions in the audit log, newest first, with paging', async () => {
    const page1 = await as(
      app,
      cookies.owner,
    )({ url: `/api/v1/projects/${projectId}/audit?limit=3` });
    const body = page1.json<{
      entries: { id: string; action: string; user: { name: string } | null }[];
      nextBefore: string;
    }>();
    expect(body.entries).toHaveLength(3);
    expect(body.entries[0]?.action).toBe('token.revoke');
    expect(body.entries[0]?.user?.name).toBe('owner');
    const page2 = await as(
      app,
      cookies.owner,
    )({ url: `/api/v1/projects/${projectId}/audit?before=${body.nextBefore}&limit=200` });
    const all = [...body.entries, ...page2.json<{ entries: { action: string }[] }>().entries].map(
      (e) => e.action,
    );
    expect(all).toEqual(
      expect.arrayContaining([
        'project.create',
        'member.set',
        'project.update',
        'key.create',
        'key.revoke',
        'token.create',
        'token.revoke',
      ]),
    );
    expect(page2.json<{ nextBefore: string | null }>().nextBefore).toBeNull();
  });

  it('admins manage users; a disabled user loses their sessions', async () => {
    const r = await as(
      app,
      cookies.admin,
    )({
      method: 'POST',
      url: '/api/v1/users',
      payload: { email: 'New@Example.com', name: 'New', password: 'long enough 1' },
    });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ email: 'new@example.com', isAdmin: false });
    const dup = await as(
      app,
      cookies.admin,
    )({
      method: 'POST',
      url: '/api/v1/users',
      payload: { email: 'new@example.com', name: 'N', password: 'long enough 1' },
    });
    expect(dup.statusCode).toBe(409);

    const victim = await createUser(t.db, { email: 'leaver@example.com' });
    expect((await as(app, victim.cookie)({ url: '/api/v1/auth/me' })).statusCode).toBe(200);
    const off = await as(
      app,
      cookies.admin,
    )({ method: 'PATCH', url: `/api/v1/users/${victim.id}`, payload: { disabled: true } });
    expect(off.statusCode).toBe(200);
    expect((await as(app, victim.cookie)({ url: '/api/v1/auth/me' })).statusCode).toBe(401);

    const self = await as(
      app,
      cookies.admin,
    )({ method: 'PATCH', url: `/api/v1/users/${ids.admin}`, payload: { isAdmin: false } });
    expect(self.statusCode).toBe(400);
  });

  it('rejects malformed ids with 400', async () => {
    const r = await as(app, cookies.admin)({ url: '/api/v1/projects/abc' });
    expect(r.statusCode).toBe(400);
  });
});
