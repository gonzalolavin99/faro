import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ensureEventPartitions,
  listEventPartitions,
  partitionDay,
  partitionName,
  utcDay,
} from '../src/db/partitions.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

describe('partition naming', () => {
  it('uses the UTC day', () => {
    expect(partitionName(new Date('2026-12-06T23:59:59-03:00'))).toBe('events_p20261207');
    expect(utcDay(new Date('2026-12-06T10:00:00Z')).toISOString()).toBe('2026-12-06T00:00:00.000Z');
    expect(partitionDay('events_p20261207')?.toISOString()).toBe('2026-12-07T00:00:00.000Z');
    expect(partitionDay('events_default')).toBeUndefined();
  });
});

describe.skipIf(!hasTestDb)('core schema', () => {
  let t: TestDatabase;
  let projectId: string;
  beforeAll(async () => {
    t = await createTestDatabase();
    const p = await t.db
      .insertInto('projects')
      .values({ slug: 'shop', name: 'Shop' })
      .returning('id')
      .executeTakeFirstOrThrow();
    projectId = p.id;
  });
  afterAll(async () => {
    await t.drop();
  });

  const newIssue = (fingerprint: string) =>
    t.db
      .insertInto('issues')
      .values({
        project_id: projectId,
        fingerprint,
        fingerprint_version: 1,
        fingerprint_input: 'v1|type|Error',
        type: 'Error',
        title: 'Error: boom',
        culprit: null,
        level: 'error',
        first_seen: new Date(),
        last_seen: new Date(),
        first_release: null,
        last_release: null,
        resolved_in_release: null,
        resolved_at: null,
        ignored_until: null,
        regressed_at: null,
        assignee_id: null,
      })
      .returning(['id', 'status', 'event_count'])
      .executeTakeFirstOrThrow();

  describe('event partitions', () => {
    it('creates daily partitions idempotently', async () => {
      const from = new Date('2026-12-06T15:00:00Z');
      const created = await ensureEventPartitions(t.db, from, 3);
      expect(created).toEqual(['events_p20261206', 'events_p20261207', 'events_p20261208']);
      expect(await ensureEventPartitions(t.db, from, 3)).toEqual([]);
      expect(await ensureEventPartitions(t.db, from, 4)).toEqual(['events_p20261209']);
      expect(await listEventPartitions(t.db)).toEqual([
        'events_p20261206',
        'events_p20261207',
        'events_p20261208',
        'events_p20261209',
      ]);
    });

    it('is safe under concurrent callers', async () => {
      const from = new Date('2027-01-01T00:00:00Z');
      const results = await Promise.all(
        Array.from({ length: 5 }, () => ensureEventPartitions(t.db, from, 2)),
      );
      expect(results.flat().sort()).toEqual(['events_p20270101', 'events_p20270102']);
    });

    it('routes events to the partition of their received_at day', async () => {
      const issue = await newIssue('fp-route');
      await t.db
        .insertInto('events')
        .values({
          project_id: projectId,
          issue_id: issue.id,
          event_id: '8f1c2b8e-4c1a-4f7e-9a51-0d7c3a1b2c3d',
          received_at: new Date('2026-12-07T23:59:59.999Z'),
          occurred_at: new Date('2026-12-07T23:59:58Z'),
          release: null,
          environment: null,
          level: 'error',
          payload: JSON.stringify({ hello: 'world' }),
        })
        .execute();
      const r = await sql<{ part: string }>`
        SELECT tableoid::regclass::text AS part FROM events`.execute(t.db);
      expect(r.rows).toEqual([{ part: 'events_p20261207' }]);
    });

    it('rejects events outside any partition (no silent default partition)', async () => {
      const issue = await newIssue('fp-nopart');
      await expect(
        t.db
          .insertInto('events')
          .values({
            project_id: projectId,
            issue_id: issue.id,
            event_id: '0b9f6a52-1d2e-4c3b-8a7f-6e5d4c3b2a19',
            received_at: new Date('2030-01-01T00:00:00Z'),
            occurred_at: new Date('2030-01-01T00:00:00Z'),
            release: null,
            environment: null,
            level: 'error',
            payload: '{}',
          })
          .execute(),
      ).rejects.toThrow(/no partition/);
    });

    it('lets a whole day be dropped as one partition', async () => {
      await sql`DROP TABLE events_p20261209`.execute(t.db);
      expect(await listEventPartitions(t.db)).not.toContain('events_p20261209');
    });
  });

  describe('constraints', () => {
    it('issues default to unresolved with zero events', async () => {
      const issue = await newIssue('fp-defaults');
      expect(issue.status).toBe('unresolved');
      expect(issue.event_count).toBe('0');
    });

    it('fingerprints are unique per project', async () => {
      await newIssue('fp-dup');
      await expect(newIssue('fp-dup')).rejects.toThrow(/duplicate key/);
      const other = await t.db
        .insertInto('projects')
        .values({ slug: 'blog', name: 'Blog' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const prev = projectId;
      projectId = other.id;
      await expect(newIssue('fp-dup')).resolves.toBeDefined();
      projectId = prev;
    });

    it('event_dedupe stores each (project, eventId) once', async () => {
      const ins = () =>
        t.db
          .insertInto('event_dedupe')
          .values({ project_id: projectId, event_id: '00000000-1111-4222-8333-444444444444' })
          .onConflict((oc) => oc.doNothing())
          .returning('event_id')
          .execute();
      expect(await ins()).toHaveLength(1);
      expect(await ins()).toHaveLength(0);
    });

    it('rejects invalid statuses, levels and slugs', async () => {
      const issue = await newIssue('fp-check');
      await expect(
        sql`UPDATE issues SET status = 'deleted' WHERE id = ${issue.id}`.execute(t.db),
      ).rejects.toThrow(/check constraint/);
      await expect(
        sql`UPDATE issues SET level = 'debug' WHERE id = ${issue.id}`.execute(t.db),
      ).rejects.toThrow(/check constraint/);
      await expect(
        t.db.insertInto('projects').values({ slug: 'Bad Slug', name: 'x' }).execute(),
      ).rejects.toThrow(/check constraint/);
    });

    it('hourly counters only accept whole hours', async () => {
      const issue = await newIssue('fp-hour');
      await expect(
        t.db
          .insertInto('issue_counts_hourly')
          .values({ issue_id: issue.id, hour: new Date('2026-12-06T10:30:00Z'), count: 1 })
          .execute(),
      ).rejects.toThrow(/check constraint/);
    });

    it('deleting a project cascades to its issues and fingerprints', async () => {
      const p = await t.db
        .insertInto('projects')
        .values({ slug: 'tmp', name: 'Tmp' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const prev = projectId;
      projectId = p.id;
      const issue = await newIssue('fp-cascade');
      await t.db
        .insertInto('issue_fingerprints')
        .values({ project_id: p.id, fingerprint: 'fp-cascade', issue_id: issue.id })
        .execute();
      projectId = prev;
      await t.db.deleteFrom('projects').where('id', '=', p.id).execute();
      const left = await t.db
        .selectFrom('issue_fingerprints')
        .where('project_id', '=', p.id)
        .selectAll()
        .execute();
      expect(left).toEqual([]);
    });

    it('supports trigram search on titles', async () => {
      const r = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM issues WHERE title % 'Error: bom'`.execute(t.db);
      expect(Number(r.rows[0]?.n)).toBeGreaterThan(0);
    });
  });
});
