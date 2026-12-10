import { computeFingerprint } from '@faro/grouping';
import type { FaroEvent } from '@faro/protocol';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectCache } from '../src/ingest/index.js';
import { createProject } from '../src/projects.js';
import type { Job } from '../src/queue/index.js';
import { EventProcessor } from '../src/worker/index.js';
import { as, buildTestApp, createUser } from './helpers/api.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

interface Issue {
  id: string;
  title: string;
  status: string;
  eventCount: number;
  level: string;
  stats24h: number[];
  resolvedInRelease: string | null;
  ignoredUntil: { untilEventCount?: number; untilDate?: string } | null;
  assigneeId: string | null;
}
interface Page {
  issues: Issue[];
  nextCursor: string | null;
}

let seq = 0;
const event = (o: {
  type?: string;
  fn?: string;
  message?: string;
  level?: FaroEvent['level'];
  release?: string;
  environment?: string;
  user?: string;
  minutesAgo?: number;
}): FaroEvent => ({
  v: 1,
  eventId: crypto.randomUUID(),
  timestamp: new Date(Date.now() - (o.minutesAgo ?? 0) * 60_000).toISOString(),
  platform: 'node',
  level: o.level ?? 'error',
  ...(o.release ? { release: o.release } : {}),
  ...(o.environment ? { environment: o.environment } : {}),
  ...(o.user ? { user: { id: o.user } } : {}),
  exception: {
    type: o.type ?? 'Error',
    message: o.message ?? 'boom',
    stack: [
      { file: '/srv/app/src/x.ts', function: o.fn ?? 'handler', line: 1, column: 1, inApp: true },
    ],
  },
  sdk: { name: 'test', version: '0' },
});

describe.skipIf(!hasTestDb)('issues API', () => {
  let t: TestDatabase;
  let app: FastifyInstance;
  let projectId: string;
  let member: { id: string; cookie: string };
  let outsider: { id: string; cookie: string };
  let processor: EventProcessor;
  const byTitle = new Map<string, string>();

  const ingest = async (events: FaroEvent[], pid = projectId) => {
    const jobs: Job[] = events.map((e) => {
      seq++;
      return {
        id: String(seq),
        kind: 'event.process',
        payload: { projectId: pid, receivedAt: new Date().toISOString(), event: e },
        attempts: 1,
        maxAttempts: 5,
        lease: `${String(seq)}:1`,
      };
    });
    const out = await processor.process(jobs);
    expect(out.failures.size).toBe(0);
  };
  const get = <T>(url: string, cookie = member.cookie) =>
    as(
      app,
      cookie,
    )({ url }).then((r) => {
      expect(r.statusCode, r.body).toBe(200);
      return r.json<T>();
    });
  const post = (url: string, payload: object, cookie = member.cookie) =>
    as(app, cookie)({ method: 'POST', url, payload });

  beforeAll(async () => {
    t = await createTestDatabase();
    app = buildTestApp(t.url, t.db);
    processor = new EventProcessor(t.db, new ProjectCache(t.db, 0));
    projectId = (await createProject(t.db, { slug: 'shop', name: 'Shop' })).id;
    member = await createUser(t.db, { email: 'member@example.com' });
    outsider = await createUser(t.db, { email: 'outsider@example.com' });
    await t.db
      .insertInto('project_members')
      .values({ project_id: projectId, user_id: member.id, role: 'member' })
      .execute();

    // A: 5 events, prod, web@1 and web@2, 3 users. B: 2 warnings, staging. C: 1 fatal, old.
    await ingest([
      ...[1, 2, 3, 4, 5].map((i) =>
        event({
          fn: 'checkout',
          message: 'cart 100% broken',
          release: i < 3 ? 'web@1' : 'web@2',
          environment: 'production',
          user: `u${String(i % 3)}`,
          minutesAgo: 10 * i,
        }),
      ),
      event({
        type: 'RangeError',
        fn: 'paginate',
        level: 'warning',
        environment: 'staging',
        minutesAgo: 5,
      }),
      event({
        type: 'RangeError',
        fn: 'paginate',
        level: 'warning',
        environment: 'staging',
        minutesAgo: 2,
      }),
      event({ type: 'SyntaxError', fn: 'parseConfig', level: 'fatal', minutesAgo: 60 * 30 }),
    ]);
    const issues = await t.db.selectFrom('issues').select(['id', 'type']).execute();
    for (const i of issues) byTitle.set(i.type, i.id);
  });
  afterAll(async () => {
    await app.close();
    await t.drop();
  });

  const list = (query = '') => get<Page>(`/api/v1/projects/${projectId}/issues${query}`);

  it('lists unresolved issues by last seen with 24h sparklines', async () => {
    const page = await list();
    expect(page.issues.map((i) => i.title)).toEqual([
      'RangeError: boom',
      'Error: cart 100% broken',
      'SyntaxError: boom',
    ]);
    const a = page.issues[1];
    expect(a?.eventCount).toBe(5);
    expect(a?.stats24h).toHaveLength(24);
    expect(a?.stats24h.reduce((x, y) => x + y, 0)).toBe(5);
    expect(page.issues[2]?.stats24h.reduce((x, y) => x + y, 0)).toBe(0); // 30 hours ago
    expect(page.nextCursor).toBeNull();
  });

  it('filters by level, release, environment and text (LIKE wildcards are literal)', async () => {
    const titles = async (q: string) => (await list(q)).issues.map((i) => i.title);
    expect(await titles('?level=warning')).toEqual(['RangeError: boom']);
    expect(await titles('?release=web%401')).toEqual(['Error: cart 100% broken']);
    expect(await titles('?environment=staging')).toEqual(['RangeError: boom']);
    expect(await titles('?q=100%25')).toEqual(['Error: cart 100% broken']);
    expect(await titles('?q=checkout')).toEqual(['Error: cart 100% broken']); // culprit
    expect(await titles('?q=_')).toEqual([]);
    expect(await titles('?q=nothing-like-this')).toEqual([]);
  });

  it('paginates with an opaque keyset cursor for every sort', async () => {
    for (const sort of ['last_seen', 'first_seen', 'events']) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Page = await list(`?sort=${sort}&limit=1${cursor ? `&cursor=${cursor}` : ''}`);
        seen.push(...page.issues.map((i) => i.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(new Set(seen).size).toBe(3);
      if (sort === 'events') expect(seen[0]).toBe(byTitle.get('Error'));
    }
    const bad = await as(
      app,
      member.cookie,
    )({ url: `/api/v1/projects/${projectId}/issues?cursor=nope` });
    expect(bad.statusCode).toBe(400);
    const first = await list('?sort=events&limit=1');
    const mixed = await as(
      app,
      member.cookie,
    )({
      url: `/api/v1/projects/${projectId}/issues?sort=first_seen&cursor=${first.nextCursor ?? ''}`,
    });
    expect(mixed.json<{ error: { code: string } }>().error.code).toBe('invalid_cursor');
  });

  it('returns detail with the latest event and the grouping explanation', async () => {
    const id = byTitle.get('Error') ?? '';
    const d = await get<{
      eventCount: number;
      fingerprintInput: string;
      latestEvent: FaroEvent;
      mergedFingerprints: number;
    }>(`/api/v1/issues/${id}`);
    expect(d.eventCount).toBe(5);
    expect(d.fingerprintInput).toContain('checkout');
    // Latest by arrival (received_at, then insertion order): the last event of the batch.
    expect(d.latestEvent.release).toBe('web@2');
    expect(d.mergedFingerprints).toBe(0);
  });

  it('lists events with cursors and serves one event', async () => {
    const id = byTitle.get('Error') ?? '';
    const p1 = await get<{
      events: { eventId: string; message: string; userId: string }[];
      nextCursor: string;
    }>(`/api/v1/issues/${id}/events?limit=3`);
    expect(p1.events).toHaveLength(3);
    expect(p1.events[0]).toMatchObject({
      message: 'cart 100% broken',
      userId: expect.stringMatching(/^u\d$/) as unknown,
    });
    const p2 = await get<{ events: { eventId: string }[]; nextCursor: string | null }>(
      `/api/v1/issues/${id}/events?limit=3&cursor=${p1.nextCursor}`,
    );
    expect(p2.events).toHaveLength(2);
    expect(p2.nextCursor).toBeNull();
    const one = await get<{ event: FaroEvent }>(
      `/api/v1/issues/${id}/events/${p2.events[0]?.eventId ?? ''}`,
    );
    expect(one.event.exception?.message).toBe('cart 100% broken');
    const other = byTitle.get('RangeError') ?? '';
    expect(
      (
        await as(
          app,
          member.cookie,
        )({ url: `/api/v1/issues/${other}/events/${p2.events[0]?.eventId ?? ''}` })
      ).statusCode,
    ).toBe(404);
  });

  it('serves counts over time, filling empty buckets', async () => {
    const id = byTitle.get('Error') ?? '';
    const day = await get<{ interval: string; points: { count: number }[] }>(
      `/api/v1/issues/${id}/counts`,
    );
    expect(day.interval).toBe('hour');
    expect(day.points).toHaveLength(24);
    expect(day.points.reduce((n, p) => n + p.count, 0)).toBe(5);
    const month = await get<{ interval: string; points: { count: number }[] }>(
      `/api/v1/issues/${byTitle.get('SyntaxError') ?? ''}/counts?range=30d`,
    );
    expect(month.interval).toBe('day');
    expect(month.points).toHaveLength(30);
    expect(month.points.reduce((n, p) => n + p.count, 0)).toBe(1);
  });

  it('serves the top values of each tag with totals', async () => {
    const id = byTitle.get('Error') ?? '';
    const { tags } = await get<{
      tags: { key: string; total: number; values: { value: string; count: number }[] }[];
    }>(`/api/v1/issues/${id}/tags?limit=1`);
    const release = tags.find((x) => x.key === 'release');
    expect(release).toMatchObject({ total: 5, values: [{ value: 'web@2', count: 3 }] });
    expect(tags.map((x) => x.key)).toEqual(
      expect.arrayContaining(['environment', 'level', 'release']),
    );
  });

  it('enforces access: 401 anonymous, 404 outside the project', async () => {
    const id = byTitle.get('Error') ?? '';
    for (const url of [
      `/api/v1/issues/${id}`,
      `/api/v1/issues/${id}/events`,
      `/api/v1/issues/${id}/tags`,
      `/api/v1/projects/${projectId}/issues`,
    ]) {
      expect((await as(app, undefined)({ url })).statusCode).toBe(401);
      expect((await as(app, outsider.cookie)({ url })).statusCode).toBe(404);
    }
    expect(
      (await post(`/api/v1/issues/${id}/status`, { status: 'resolved' }, outsider.cookie))
        .statusCode,
    ).toBe(404);
    expect((await as(app, member.cookie)({ url: '/api/v1/issues/999999' })).statusCode).toBe(404);
  });

  it('resolves, resolves in next release, ignores with conditions, reopens; all audited', async () => {
    const id = byTitle.get('Error') ?? '';
    const status = async (payload: object) => {
      const r = await post(`/api/v1/issues/${id}/status`, payload);
      expect(r.statusCode, r.body).toBe(200);
      return r.json<Issue>();
    };
    expect(await status({ status: 'resolved' })).toMatchObject({
      status: 'resolved',
      resolvedInRelease: null,
    });
    expect(await status({ status: 'resolved', inNextRelease: true })).toMatchObject({
      resolvedInRelease: 'web@2',
    });
    const ignored = await status({
      status: 'ignored',
      untilEvents: 100,
      untilDate: '2030-01-01T00:00:00Z',
    });
    expect(ignored).toMatchObject({
      status: 'ignored',
      resolvedInRelease: null,
      ignoredUntil: { untilEventCount: 105, untilDate: '2030-01-01T00:00:00.000Z' },
    });
    expect(await status({ status: 'unresolved' })).toMatchObject({
      status: 'unresolved',
      ignoredUntil: null,
    });
    expect((await post(`/api/v1/issues/${id}/status`, { status: 'archived' })).statusCode).toBe(
      400,
    );

    const summary = await get<Record<string, number>>(
      `/api/v1/projects/${projectId}/issues/summary`,
    );
    expect(summary).toEqual({ unresolved: 3, resolved: 0, ignored: 0 });

    const actions = await t.db
      .selectFrom('audit_log')
      .select('action')
      .where('target', '=', `issue:${id}`)
      .orderBy('id')
      .execute();
    expect(actions.map((a) => a.action)).toEqual([
      'issue.resolve',
      'issue.resolve',
      'issue.ignore',
      'issue.reopen',
    ]);
  });

  it('needs a release to resolve "in next release"', async () => {
    const other = (await createProject(t.db, { slug: 'norel', name: 'No releases' })).id;
    await t.db
      .insertInto('project_members')
      .values({ project_id: other, user_id: member.id, role: 'member' })
      .execute();
    await ingest([event({ fn: 'lonely' })], other);
    const issue = await t.db
      .selectFrom('issues')
      .select('id')
      .where('project_id', '=', other)
      .executeTakeFirstOrThrow();
    const r = await post(`/api/v1/issues/${issue.id}/status`, {
      status: 'resolved',
      inNextRelease: true,
    });
    expect(r.json<{ error: { code: string } }>().error.code).toBe('no_release');
  });

  it('"resolve in next release" records the newest release by semver, not the last seen', async () => {
    const pid = (await createProject(t.db, { slug: 'semver', name: 'Semver' })).id;
    await t.db
      .insertInto('project_members')
      .values({ project_id: pid, user_id: member.id, role: 'member' })
      .execute();
    await ingest([event({ fn: 'semver', release: 'app@2.0.0' })], pid);
    await ingest([event({ fn: 'semver', release: 'app@1.9.1' })], pid); // hotfix, seen later
    const issue = await t.db
      .selectFrom('issues')
      .select('id')
      .where('project_id', '=', pid)
      .executeTakeFirstOrThrow();
    const r = await post(`/api/v1/issues/${issue.id}/status`, {
      status: 'resolved',
      inNextRelease: true,
    });
    expect(r.json<Issue>().resolvedInRelease).toBe('app@2.0.0');
  });

  it('assigns to project members only', async () => {
    const id = byTitle.get('RangeError') ?? '';
    const patch = (assigneeId: string | null) =>
      as(
        app,
        member.cookie,
      )({ method: 'PATCH', url: `/api/v1/issues/${id}`, payload: { assigneeId } });
    expect((await patch(member.id)).json<Issue>().assigneeId).toBe(member.id);
    expect((await patch(outsider.id)).statusCode).toBe(400);
    expect((await patch(null)).json<Issue>().assigneeId).toBeNull();
  });

  it('merges issues: events, counters, tags and future events go to the kept issue', async () => {
    const keep = byTitle.get('RangeError') ?? '';
    const gone = byTitle.get('SyntaxError') ?? '';
    const r = await post('/api/v1/issues/merge', { issueIds: [gone, keep], into: keep });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json<Issue>()).toMatchObject({ id: keep, eventCount: 3 });
    expect((await as(app, member.cookie)({ url: `/api/v1/issues/${gone}` })).statusCode).toBe(404);
    const events = await get<{ events: unknown[] }>(`/api/v1/issues/${keep}/events`);
    expect(events.events).toHaveLength(3);
    const month = await get<{ points: { count: number }[] }>(
      `/api/v1/issues/${keep}/counts?range=30d`,
    );
    expect(month.points.reduce((n, p) => n + p.count, 0)).toBe(3);
    const { tags } = await get<{
      tags: { key: string; values: { value: string; count: number }[] }[];
    }>(`/api/v1/issues/${keep}/tags`);
    expect(tags.find((x) => x.key === 'level')?.values).toEqual([
      expect.objectContaining({ value: 'warning', count: 2 }),
      expect.objectContaining({ value: 'fatal', count: 1 }),
    ]);
    expect(
      (await get<{ mergedFingerprints: number }>(`/api/v1/issues/${keep}`)).mergedFingerprints,
    ).toBe(1);

    // A new SyntaxError event now lands in the kept issue.
    await ingest([event({ type: 'SyntaxError', fn: 'parseConfig', level: 'fatal' })]);
    expect((await get<Issue>(`/api/v1/issues/${keep}`)).eventCount).toBe(4);
    expect(
      await t.db.selectFrom('issues').select('id').where('id', '=', gone).executeTakeFirst(),
    ).toBeUndefined();
  });

  it('refuses to merge across projects or unknown issues', async () => {
    const otherIssue = await t.db
      .selectFrom('issues as i')
      .innerJoin('projects as p', 'p.id', 'i.project_id')
      .select('i.id')
      .where('p.slug', '=', 'norel')
      .executeTakeFirstOrThrow();
    const keep = byTitle.get('Error') ?? '';
    expect(
      (await post('/api/v1/issues/merge', { issueIds: [keep, otherIssue.id] })).json<{
        error: { code: string };
      }>().error.code,
    ).toBe('different_projects');
    expect((await post('/api/v1/issues/merge', { issueIds: [keep, '999999'] })).statusCode).toBe(
      404,
    );
    expect((await post('/api/v1/issues/merge', { issueIds: [keep] })).statusCode).toBe(400);
    expect(
      (
        await post(
          '/api/v1/issues/merge',
          { issueIds: [keep, byTitle.get('RangeError') ?? ''] },
          outsider.cookie,
        )
      ).statusCode,
    ).toBe(404);
  });

  it('worker follows an alias created by a concurrent merge instead of keeping a duplicate issue', async () => {
    const target = byTitle.get('Error') ?? '';
    const e = event({ type: 'EvalError', fn: 'raceCondition' });
    const fp = computeFingerprint(e, { roots: [] }).hash;
    // Simulate a merge committing between the worker's alias lookup and its issue insert.
    await sql`
      CREATE FUNCTION plant_alias() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.fingerprint = ${sql.lit(fp)} THEN
          INSERT INTO issue_fingerprints (project_id, fingerprint, issue_id)
          VALUES (NEW.project_id, NEW.fingerprint, ${sql.lit(Number(target))});
        END IF;
        RETURN NEW;
      END $$`.execute(t.db);
    await sql`CREATE TRIGGER plant_alias AFTER INSERT ON issues FOR EACH ROW EXECUTE FUNCTION plant_alias()`.execute(
      t.db,
    );
    try {
      const before = (await get<Issue>(`/api/v1/issues/${target}`)).eventCount;
      await ingest([e]);
      expect((await get<Issue>(`/api/v1/issues/${target}`)).eventCount).toBe(before + 1);
      const dup = await t.db
        .selectFrom('issues')
        .select('id')
        .where('fingerprint', '=', fp)
        .executeTakeFirst();
      expect(dup).toBeUndefined();
    } finally {
      await sql`DROP TRIGGER plant_alias ON issues`.execute(t.db);
      await sql`DROP FUNCTION plant_alias()`.execute(t.db);
    }
  });
});
