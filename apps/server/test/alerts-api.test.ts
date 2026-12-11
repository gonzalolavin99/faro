import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProject } from '../src/projects.js';
import { as, buildTestApp, createUser } from './helpers/api.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

interface Rule {
  id: string;
  name: string;
  trigger: string;
  action: { type: string };
  secretSet: boolean;
  secret?: string;
  enabled: boolean;
  throttleMinutes: number;
}

describe.skipIf(!hasTestDb)('alert rules API', () => {
  let t: TestDatabase;
  let app: FastifyInstance;
  let noSinkApp: FastifyInstance;
  let dir: string;
  let projectId: string;
  let otherProject: string;
  let owner: { id: string; cookie: string };
  let member: { id: string; cookie: string };
  let outsider: { id: string; cookie: string };
  const base = () => `/api/v1/projects/${projectId}/alert-rules`;
  const webhook = { type: 'webhook', url: 'https://hooks.example.com/faro' };

  beforeAll(async () => {
    t = await createTestDatabase();
    dir = mkdtempSync(join(tmpdir(), 'faro-sink-'));
    app = buildTestApp(t.url, t.db, {
      FARO_ALERT_FILE_DIR: dir,
      FARO_ALERT_ALLOWED_HOSTS: 'hooks.internal',
    });
    noSinkApp = buildTestApp(t.url, t.db);
    projectId = (await createProject(t.db, { slug: 'shop', name: 'Shop' })).id;
    otherProject = (await createProject(t.db, { slug: 'other', name: 'Other' })).id;
    owner = await createUser(t.db, { email: 'owner@example.com' });
    member = await createUser(t.db, { email: 'member@example.com' });
    outsider = await createUser(t.db, { email: 'outsider@example.com' });
    await t.db
      .insertInto('project_members')
      .values([
        { project_id: projectId, user_id: owner.id, role: 'owner' },
        { project_id: projectId, user_id: member.id, role: 'member' },
        { project_id: otherProject, user_id: owner.id, role: 'owner' },
      ])
      .execute();
  });
  afterAll(async () => {
    await app.close();
    await noSinkApp.close();
    await t.drop();
    rmSync(dir, { recursive: true, force: true });
  });

  const create = (payload: object, cookie = owner.cookie, a = app) =>
    as(a, cookie)({ method: 'POST', url: base(), payload });

  it('creates a webhook rule and shows its secret only once', async () => {
    const r = await create({ name: 'New issues', trigger: 'new_issue', action: webhook });
    expect(r.statusCode, r.body).toBe(201);
    const rule = r.json<Rule>();
    expect(rule).toMatchObject({
      name: 'New issues',
      secretSet: true,
      enabled: true,
      throttleMinutes: 60,
    });
    expect(rule.secret).toMatch(/^whsec_/);
    const list = await as(app, owner.cookie)({ url: base() });
    const listed = list.json<{ rules: Rule[] }>().rules.find((x) => x.id === rule.id);
    expect(listed).toMatchObject({ secretSet: true });
    expect(listed?.secret).toBeUndefined();
    expect(list.body).not.toContain(rule.secret);
  });

  it('only owners manage alert rules; others get 403/404', async () => {
    expect(
      (await create({ name: 'x', trigger: 'new_issue', action: webhook }, member.cookie))
        .statusCode,
    ).toBe(403);
    expect((await as(app, member.cookie)({ url: base() })).statusCode).toBe(403);
    expect((await as(app, outsider.cookie)({ url: base() })).statusCode).toBe(404);
    expect((await as(app, undefined)({ url: base() })).statusCode).toBe(401);
    expect(
      (await as(app, member.cookie)({ url: `/api/v1/projects/${projectId}/alert-deliveries` }))
        .statusCode,
    ).toBe(403);
  });

  it('validates rules', async () => {
    const bad = async (payload: object, code: string, a = app) => {
      const r = await create(payload, owner.cookie, a);
      expect(r.statusCode, r.body).toBe(400);
      expect(r.json<{ error: { code: string } }>().error.code).toBe(code);
    };
    await bad({ name: 's', trigger: 'spike', action: webhook }, 'invalid_rule');
    await bad(
      {
        name: 's',
        trigger: 'new_issue',
        conditions: { spike: { count: 1, windowMinutes: 1, factor: 1 } },
        action: webhook,
      },
      'invalid_rule',
    );
    await bad(
      { name: 'u', trigger: 'new_issue', action: { type: 'webhook', url: 'ftp://x.example/' } },
      'invalid_request',
    );
    await bad(
      {
        name: 'u',
        trigger: 'new_issue',
        action: { type: 'webhook', url: 'https://u:p@x.example/' },
      },
      'invalid_url',
    );
    for (const url of [
      'http://127.0.0.1:8080/',
      'http://[::1]/',
      'http://169.254.169.254/latest',
      'http://localhost/x',
      'http://a.localhost/',
    ]) {
      await bad(
        { name: 'u', trigger: 'new_issue', action: { type: 'webhook', url } },
        'blocked_url',
      );
    }
    await bad(
      { name: 'f', trigger: 'new_issue', action: { type: 'file', file: '../etc/passwd' } },
      'invalid_request',
    );
    await bad(
      { name: 'f', trigger: 'new_issue', action: { type: 'file', file: 'a.jsonl' } },
      'file_sink_disabled',
      noSinkApp,
    );
    await bad(
      { name: 'x', trigger: 'new_issue', conditions: { unknown: 1 }, action: webhook },
      'invalid_request',
    );
  });

  it('accepts allowed internal hosts, file sinks and spike rules', async () => {
    expect(
      (
        await create({
          name: 'i',
          trigger: 'regression',
          action: { type: 'webhook', url: 'http://hooks.internal/x' },
        })
      ).statusCode,
    ).toBe(201);
    const file = await create({
      name: 'f',
      trigger: 'new_issue',
      action: { type: 'file', file: 'alerts.jsonl' },
    });
    expect(file.json<Rule>()).toMatchObject({ secretSet: false });
    expect(file.json<Rule>().secret).toBeUndefined();
    const spike = await create({
      name: 'Spikes',
      trigger: 'spike',
      conditions: {
        environment: 'prod',
        minLevel: 'error',
        spike: { count: 100, windowMinutes: 10, factor: 5 },
      },
      action: webhook,
      throttleMinutes: 30,
    });
    expect(spike.statusCode, spike.body).toBe(201);
  });

  it('updates, rotates the secret, disables and deletes; all audited', async () => {
    const rule = (
      await create({ name: 'Old', trigger: 'new_issue', action: webhook })
    ).json<Rule>();
    const patch = (payload: object) =>
      as(app, owner.cookie)({ method: 'PATCH', url: `${base()}/${rule.id}`, payload });
    const renamed = await patch({ name: 'New', enabled: false, throttleMinutes: 5 });
    expect(renamed.json<Rule>()).toMatchObject({ name: 'New', enabled: false, throttleMinutes: 5 });
    expect(renamed.json<Rule>().secret).toBeUndefined();
    const rotated = (await patch({ rotateSecret: true })).json<Rule>();
    expect(rotated.secret).toMatch(/^whsec_/);
    expect(rotated.secret).not.toBe(rule.secret);
    // Spike conditions cannot be added to a non-spike rule.
    expect(
      (await patch({ conditions: { spike: { count: 1, windowMinutes: 1, factor: 1 } } }))
        .statusCode,
    ).toBe(400);
    const del = await as(app, owner.cookie)({ method: 'DELETE', url: `${base()}/${rule.id}` });
    expect(del.statusCode).toBe(204);
    expect((await patch({ name: 'gone' })).statusCode).toBe(404);
    const actions = await t.db
      .selectFrom('audit_log')
      .select(['action', 'details'])
      .where('target', '=', `alert_rule:${rule.id}`)
      .orderBy('id')
      .execute();
    expect(actions.map((a) => a.action)).toEqual([
      'alert_rule.create',
      'alert_rule.update',
      'alert_rule.update',
      'alert_rule.delete',
    ]);
    expect(JSON.stringify(actions)).not.toContain('whsec_');
  });

  it("rules of another project answer 404, even to its owner's id guesses", async () => {
    const other = (
      await as(
        app,
        owner.cookie,
      )({
        method: 'POST',
        url: `/api/v1/projects/${otherProject}/alert-rules`,
        payload: { name: 'o', trigger: 'new_issue', action: webhook },
      })
    ).json<Rule>();
    const r = await as(
      app,
      owner.cookie,
    )({ method: 'PATCH', url: `${base()}/${other.id}`, payload: { name: 'x' } });
    expect(r.statusCode).toBe(404);
    const d = await as(app, owner.cookie)({ method: 'DELETE', url: `${base()}/${other.id}` });
    expect(d.statusCode).toBe(404);
  });

  it('queues a test delivery and lists deliveries newest first', async () => {
    const rule = (await create({ name: 'T', trigger: 'new_issue', action: webhook })).json<Rule>();
    const r = await as(app, owner.cookie)({ method: 'POST', url: `${base()}/${rule.id}/test` });
    expect(r.statusCode).toBe(202);
    const { deliveryId } = r.json<{ deliveryId: string }>();
    const list = await as(
      app,
      owner.cookie,
    )({ url: `/api/v1/projects/${projectId}/alert-deliveries?ruleId=${rule.id}` });
    expect(list.json()).toMatchObject({
      deliveries: [
        {
          id: deliveryId,
          ruleId: rule.id,
          kind: 'test',
          state: 'pending',
          attempts: 0,
          issueId: null,
        },
      ],
      nextBefore: null,
    });
    const row = await t.db
      .selectFrom('alert_outbox')
      .select('payload')
      .where('id', '=', deliveryId)
      .executeTakeFirstOrThrow();
    expect(row.payload).toMatchObject({
      kind: 'test',
      project: { id: projectId, slug: 'shop' },
      rule: { name: 'T' },
    });
  });
});
