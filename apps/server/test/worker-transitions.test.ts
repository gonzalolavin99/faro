import { randomUUID } from 'node:crypto';
import { computeFingerprint } from '@faro/grouping';
import type { FaroEvent } from '@faro/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ProjectCache } from '../src/ingest/index.js';
import { createProject } from '../src/projects.js';
import type { Job } from '../src/queue/index.js';
import { EventProcessor } from '../src/worker/index.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

// Times are driven by each job's receivedAt (a fake clock): nothing depends on the wall clock.
const T0 = Date.parse('2026-12-10T12:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

let seq = 0;

describe.skipIf(!hasTestDb)('worker: regressions and ignore conditions (FA-19)', () => {
  let t: TestDatabase;
  let projectId: string;
  let processor: EventProcessor;

  const event = (release: string | null, occurredMin: number): FaroEvent => ({
    v: 1,
    eventId: randomUUID(),
    timestamp: at(occurredMin).toISOString(),
    platform: 'node',
    level: 'error',
    ...(release ? { release } : {}),
    exception: {
      type: 'TypeError',
      message: 'boom',
      stack: [{ file: '/srv/app/src/a.ts', function: 'f', line: 1, column: 1, inApp: true }],
    },
    sdk: { name: 'test', version: '0' },
  });
  /** One batch of events: [release, received minute, occurred minute?]. */
  const send = async (...items: [string | null, number, number?][]) => {
    const jobs: Job[] = items.map(([release, rec, occ]) => {
      seq++;
      return {
        id: String(seq),
        kind: 'event.process',
        payload: {
          projectId,
          receivedAt: at(rec).toISOString(),
          event: event(release, occ ?? rec),
        },
        attempts: 1,
        maxAttempts: 5,
        lease: `${String(seq)}:1`,
      };
    });
    const out = await processor.process(jobs);
    expect([...out.failures.values()]).toEqual([]);
    return out;
  };
  const issue = () =>
    t.db
      .selectFrom('issues')
      .selectAll()
      .where('project_id', '=', projectId)
      .executeTakeFirstOrThrow();
  const setIssue = async (values: Record<string, unknown>) => {
    await t.db.updateTable('issues').set(values).where('project_id', '=', projectId).execute();
  };

  beforeAll(async () => {
    t = await createTestDatabase();
    processor = new EventProcessor(t.db, new ProjectCache(t.db, 0, 0));
  });
  afterAll(async () => {
    await t.drop();
  });
  beforeEach(async () => {
    projectId = (await createProject(t.db, { slug: `p-${randomUUID().slice(0, 8)}`, name: 'P' }))
      .id;
  });

  describe('resolved', () => {
    it('a new event re-opens it as a regression and reports the transition once', async () => {
      await send(['app@1.0.0', 0]);
      await setIssue({ status: 'resolved', resolved_at: at(10) });
      const out = await send(['app@1.0.0', 20], ['app@1.0.0', 21]);
      const i = await issue();
      expect(i).toMatchObject({ status: 'unresolved', resolved_at: null, event_count: '3' });
      expect(i.regressed_at?.toISOString()).toBe(at(20).toISOString());
      expect(out.transitions).toEqual([
        { projectId, issueId: i.id, kind: 'regressed', at: at(20) },
      ]);
      // Already unresolved: no second transition.
      expect((await send(['app@1.0.0', 30])).transitions).toEqual([]);
    });

    it('events received before the resolution, or captured long before it, do not', async () => {
      await send([null, 0]);
      await setIssue({ status: 'resolved', resolved_at: at(10) });
      const out = await send([null, 5], [null, 30, -120]);
      expect(out.transitions).toEqual([]);
      expect(await issue()).toMatchObject({
        status: 'resolved',
        event_count: '3',
        regressed_at: null,
      });
    });
  });

  describe('resolved in next release', () => {
    beforeEach(async () => {
      await send(['app@1.2.0', 0]);
      await setIssue({ status: 'resolved', resolved_at: at(10), resolved_in_release: 'app@1.2.0' });
    });

    it('same, older and release-less events keep it resolved', async () => {
      const out = await send(['app@1.2.0', 20], ['app@1.1.9', 21], [null, 22]);
      expect(out.transitions).toEqual([]);
      expect(await issue()).toMatchObject({ status: 'resolved', resolved_in_release: 'app@1.2.0' });
    });

    it('an older hotfix release first seen after the resolution keeps it resolved (semver wins)', async () => {
      expect((await send(['app@1.1.10', 20])).transitions).toEqual([]);
    });

    it('a newer release re-opens it and clears the release', async () => {
      const out = await send(['app@1.2.0', 20], ['app@1.3.0', 25]);
      expect(out.transitions).toMatchObject([{ kind: 'regressed', at: at(25) }]);
      expect(await issue()).toMatchObject({ status: 'unresolved', resolved_in_release: null });
    });

    it('non-semver releases compare by when faro first saw them', async () => {
      await setIssue({ resolved_in_release: 'a1b2c3d' });
      await t.db
        .insertInto('releases')
        .values({ project_id: projectId, version: 'a1b2c3d', created_at: at(-60) })
        .execute();
      await t.db
        .insertInto('releases')
        .values({ project_id: projectId, version: '0ld0ld0', created_at: at(-120) })
        .execute();
      expect((await send(['0ld0ld0', 20])).transitions).toEqual([]);
      expect((await send(['f00dbee', 21])).transitions).toMatchObject([{ kind: 'regressed' }]);
    });
  });

  describe('ignored', () => {
    it('forever: stays ignored however many events arrive', async () => {
      await send([null, 0]);
      await setIssue({ status: 'ignored' });
      const out = await send(
        ...Array.from({ length: 30 }, (_, i): [null, number] => [null, i + 1]),
      );
      expect(out.transitions).toEqual([]);
      expect(await issue()).toMatchObject({ status: 'ignored', event_count: '31' });
    });

    it('until an absolute event count, across batches', async () => {
      await send([null, 0], [null, 1]); // count 2
      // "10 more events" at count 2 → re-open at 12 (the API stores the absolute count).
      await setIssue({ status: 'ignored', ignored_until: JSON.stringify({ untilEventCount: 12 }) });
      const first = await send(
        ...Array.from({ length: 6 }, (_, i): [null, number] => [null, 10 + i]),
      );
      expect(first.transitions).toEqual([]);
      expect(await issue()).toMatchObject({ status: 'ignored', event_count: '8' });
      const second = await send(
        ...Array.from({ length: 6 }, (_, i): [null, number] => [null, 20 + i]),
      );
      // Events 9..14: the 4th of the batch (minute 23) reached 12.
      expect(second.transitions).toMatchObject([{ kind: 'unignored', at: at(23) }]);
      expect(await issue()).toMatchObject({
        status: 'unresolved',
        ignored_until: null,
        regressed_at: null,
      });
    });

    it('until a date: the first event after it re-opens', async () => {
      await send([null, 0]);
      await setIssue({
        status: 'ignored',
        ignored_until: JSON.stringify({ untilDate: at(60).toISOString() }),
      });
      expect((await send([null, 59])).transitions).toEqual([]);
      expect((await send([null, 61])).transitions).toMatchObject([
        { kind: 'unignored', at: at(61) },
      ]);
      expect(await issue()).toMatchObject({ status: 'unresolved', ignored_until: null });
    });
  });

  it('a manual reopen in between keeps the worker from re-applying stale conditions', async () => {
    await send([null, 0]);
    await setIssue({ status: 'unresolved', ignored_until: null });
    expect((await send([null, 1])).transitions).toEqual([]);
  });

  it('parallel workers: one regression, exact count', async () => {
    await send(['app@1.0.0', 0]);
    await setIssue({ status: 'resolved', resolved_at: at(10) });
    const workers = Array.from(
      { length: 6 },
      () => new EventProcessor(t.db, new ProjectCache(t.db, 0, 0)),
    );
    const outs = await Promise.all(
      workers.map((w, k) => {
        const jobs: Job[] = Array.from({ length: 5 }, (_, i) => {
          seq++;
          return {
            id: String(seq),
            kind: 'event.process',
            payload: {
              projectId,
              receivedAt: at(20 + k * 5 + i).toISOString(),
              event: event('app@1.0.0', 20 + k * 5 + i),
            },
            attempts: 1,
            maxAttempts: 5,
            lease: `${String(seq)}:1`,
          };
        });
        return w.process(jobs);
      }),
    );
    for (const o of outs) expect([...o.failures.values()]).toEqual([]);
    expect(outs.flatMap((o) => o.transitions)).toHaveLength(1);
    expect(await issue()).toMatchObject({ status: 'unresolved', event_count: '31' });
  });

  it('events of two merged fingerprints in one batch both count toward the issue', async () => {
    await send([null, 0]);
    const target = await issue();
    // A second fingerprint (custom grouping) merged into the issue.
    const custom = { ...event(null, 5), fingerprint: ['checkout-timeout'] };
    const fp = computeFingerprint(custom, { roots: [] }).hash;
    await t.db
      .insertInto('issue_fingerprints')
      .values({ project_id: projectId, fingerprint: fp, issue_id: target.id })
      .execute();
    await setIssue({ status: 'ignored', ignored_until: JSON.stringify({ untilEventCount: 3 }) });
    const jobs: Job[] = [
      { ...event(null, 4), rec: 4 },
      { ...custom, rec: 6 },
    ].map(({ rec, ...e }) => {
      seq++;
      return {
        id: String(seq),
        kind: 'event.process',
        payload: { projectId, receivedAt: at(rec).toISOString(), event: e },
        attempts: 1,
        maxAttempts: 5,
        lease: `${String(seq)}:1`,
      };
    });
    const out = await processor.process(jobs);
    expect(out.transitions).toMatchObject([{ issueId: target.id, kind: 'unignored', at: at(6) }]);
    expect(await issue()).toMatchObject({ status: 'unresolved', event_count: '3' });
  });
});
