import { computeFingerprint, describeIssue, FINGERPRINT_VERSION } from '@faro/grouping';
import type { FaroEvent } from '@faro/protocol';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db/index.js';
import { ensureEventPartitions, partitionName, utcDay } from '../db/partitions.js';
import type { Database, IgnoreCondition, IssueStatus } from '../db/schema.js';
import type { EventJobPayload } from '../ingest/index.js';
import type { ProjectCache } from '../ingest/index.js';
import type { Job } from '../queue/index.js';
import type { Symbolicator } from '../sourcemaps/symbolicate.js';
import { queueAlerts, type AlertSignal, type TouchedIssue } from '../alerts/outbox.js';
import { compareReleases, loadFirstSeen } from '../releases/order.js';
import { REPROCESS_JOB_KIND, reprocessRelease, type ReprocessJobPayload } from './reprocess.js';
import { decideTransition, type IssueState, type Transition } from './transitions.js';

/** Client clocks are not trusted beyond this skew into the future. */
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const MAX_TAG_VALUE = 200;

export interface ProcessedEvent {
  jobId: string;
  eventId: string;
  projectId: string;
  issueId: string;
  newIssue: boolean;
}

/** An issue re-opened by this batch's events (FA-19); input for alerts (FA-20). */
export interface IssueTransition {
  projectId: string;
  issueId: string;
  kind: Transition['kind'];
  at: Date;
}

export interface BatchOutcome {
  processed: ProcessedEvent[];
  transitions: IssueTransition[];
  /** Alerts written to the outbox. */
  alerts: number;
  duplicates: string[];
  /** Jobs dropped on purpose (unknown project, malformed payload): acked, not retried. */
  dropped: string[];
  failures: Map<string, Error>;
}

interface Prepared {
  job: Job;
  projectId: string;
  event: FaroEvent;
  receivedAt: Date;
  occurredAt: Date;
  fingerprint: string;
  fingerprintInput: string;
  type: string;
  title: string;
  culprit: string | null;
  tags: [string, string][];
}

interface Group {
  key: string;
  projectId: string;
  fingerprint: string;
  items: Prepared[];
}

function implicitTags(e: FaroEvent): [string, string][] {
  const tags = new Map<string, string>(Object.entries(e.tags ?? {}));
  tags.set('level', e.level);
  if (e.environment) tags.set('environment', e.environment);
  if (e.release) tags.set('release', e.release);
  if (e.context?.browser?.name) tags.set('browser', e.context.browser.name);
  if (e.context?.os?.name) tags.set('os', e.context.os.name);
  if (e.context?.runtime?.name) {
    tags.set('runtime', `${e.context.runtime.name} ${e.context.runtime.version ?? ''}`.trim());
  }
  return [...tags].map(([k, v]) => [k, v.slice(0, MAX_TAG_VALUE)]);
}

const hourOf = (d: Date): string =>
  new Date(Math.floor(d.getTime() / 3_600_000) * 3_600_000).toISOString();

/**
 * Turns `event.process` jobs into stored events and issues (PLAN §7, ADR 0005).
 * A batch is processed in one transaction with per-issue aggregation; if it fails, each job is
 * retried alone so one poison job cannot block the others.
 */
export class EventProcessor {
  private readonly knownPartitions = new Set<string>();
  private readonly knownReleases = new Set<string>();
  /** Called after a committed batch queued alerts (wakes the alert sender). */
  onAlertsQueued?: (() => void) | undefined;

  constructor(
    private readonly db: Db,
    private readonly projects: ProjectCache,
    private readonly now: () => Date = () => new Date(),
    /** Resolves minified frames before fingerprinting (optional: frames are kept as sent). */
    private readonly symbolicator?: Symbolicator,
    private readonly log?: { warn(obj: object, msg: string): void },
  ) {}

  /** Adapter for `startConsumer({ batchHandler })`: events, plus re-symbolication jobs. */
  readonly handleBatch = async (jobs: Job[]): Promise<Map<string, Error>> => {
    const events = jobs.filter((j) => j.kind !== REPROCESS_JOB_KIND);
    const failures =
      events.length > 0 ? (await this.process(events)).failures : new Map<string, Error>();
    for (const job of jobs.filter((j) => j.kind === REPROCESS_JOB_KIND)) {
      try {
        if (this.symbolicator) {
          await reprocessRelease(this.db, this.symbolicator, job.payload as ReprocessJobPayload);
        }
      } catch (err) {
        failures.set(job.id, err instanceof Error ? err : new Error(String(err)));
      }
    }
    return failures;
  };

  async process(jobs: Job[]): Promise<BatchOutcome> {
    const outcome: BatchOutcome = {
      processed: [],
      transitions: [],
      alerts: 0,
      duplicates: [],
      dropped: [],
      failures: new Map(),
    };
    const prepared: Prepared[] = [];
    for (const job of jobs) {
      try {
        const p = await this.prepare(job);
        if (p) prepared.push(p);
        else outcome.dropped.push(job.id);
      } catch (err) {
        outcome.failures.set(job.id, err instanceof Error ? err : new Error(String(err)));
      }
    }
    if (prepared.length === 0) return outcome;

    try {
      await this.ensureReleases(prepared);
      await this.ensurePartitions(prepared);
      this.merge(outcome, await this.db.transaction().execute((trx) => this.store(trx, prepared)));
    } catch (batchError) {
      if (prepared.length === 1) {
        const only = prepared[0] as Prepared;
        outcome.failures.set(
          only.job.id,
          batchError instanceof Error ? batchError : new Error(String(batchError)),
        );
        return outcome;
      }
      // Isolate the failing job(s): process one by one.
      for (const p of prepared) {
        try {
          await this.ensurePartitions([p]);
          this.merge(outcome, await this.db.transaction().execute((trx) => this.store(trx, [p])));
        } catch (err) {
          outcome.failures.set(p.job.id, err instanceof Error ? err : new Error(String(err)));
        }
      }
    }
    return outcome;
  }

  private merge(into: BatchOutcome, r: Stored): void {
    into.processed.push(...r.processed);
    into.transitions.push(...r.transitions);
    into.alerts += r.alerts;
    if (r.alerts > 0) this.onAlertsQueued?.();
    into.duplicates.push(...r.duplicates);
  }

  private async prepare(job: Job): Promise<Prepared | undefined> {
    const payload = job.payload as Partial<EventJobPayload> | null;
    const event = payload?.event;
    if (!payload?.projectId || !payload.receivedAt || !event?.eventId) return undefined;
    const project = await this.projects.get(payload.projectId);
    if (!project) return undefined; // project deleted since ingest

    const receivedAt = new Date(payload.receivedAt);
    const claimed = new Date(event.timestamp);
    const occurredAt =
      Number.isNaN(claimed.getTime()) ||
      claimed.getTime() > receivedAt.getTime() + MAX_FUTURE_SKEW_MS
        ? receivedAt
        : claimed;

    // Source maps first: the fingerprint uses original frames (PLAN §7.3).
    let resolved: FaroEvent = event;
    if (this.symbolicator) {
      try {
        resolved = await this.symbolicator.symbolicate(project.id, event);
      } catch (err) {
        // Never fail an event over source maps: keep the minified frames.
        this.log?.warn({ err, projectId: project.id }, 'symbolication failed');
      }
    }
    return this.describe(
      job,
      project.id,
      project.settings.roots ?? [],
      resolved,
      receivedAt,
      occurredAt,
    );
  }

  private describe(
    job: Job,
    projectId: string,
    roots: string[],
    event: FaroEvent,
    receivedAt: Date,
    occurredAt: Date,
  ): Prepared {
    const fp = computeFingerprint(event, { roots });
    const { title, culprit } = describeIssue(event, { roots });
    return {
      job,
      projectId,
      event,
      receivedAt,
      occurredAt,
      fingerprint: fp.hash,
      fingerprintInput: fp.input,
      type: event.exception?.type ?? 'Message',
      title,
      culprit: culprit ?? null,
      tags: implicitTags(event),
    };
  }

  /** Releases are created when first seen (outside the batch transaction: idempotent). */
  private async ensureReleases(items: Prepared[]): Promise<void> {
    const missing = new Map<string, { project_id: string; version: string }>();
    for (const p of items) {
      if (!p.event.release) continue;
      const key = `${p.projectId}\0${p.event.release}`;
      if (!this.knownReleases.has(key))
        missing.set(key, { project_id: p.projectId, version: p.event.release });
    }
    if (missing.size === 0) return;
    const rows = [...missing.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    await this.db
      .insertInto('releases')
      .values(rows.map(([, v]) => v))
      .onConflict((oc) => oc.columns(['project_id', 'version']).doNothing())
      .execute();
    if (this.knownReleases.size > 50_000) this.knownReleases.clear();
    for (const [key] of rows) this.knownReleases.add(key);
  }

  private async ensurePartitions(items: Prepared[]): Promise<void> {
    const days = new Map<string, Date>();
    for (const p of items) {
      const name = partitionName(p.receivedAt);
      if (!this.knownPartitions.has(name)) days.set(name, utcDay(p.receivedAt));
    }
    for (const [name, day] of days) {
      await ensureEventPartitions(this.db, day, 1);
      this.knownPartitions.add(name);
    }
  }

  private async bumpIssue(
    trx: Transaction<Database>,
    issueId: string,
    n: number,
    lastSeen: Date,
    lastRelease: string | null,
  ): Promise<StateRow> {
    const r = await sql<StateRow>`
      UPDATE issues SET
        event_count = event_count + ${n},
        last_seen = greatest(last_seen, ${lastSeen}),
        last_release = coalesce(${lastRelease}, last_release)
      WHERE id = ${issueId}
      RETURNING ${sql.raw(STATE_COLUMNS)}`.execute(trx);
    const row = r.rows[0];
    if (!row) throw new Error(`issue ${issueId} vanished during the batch`);
    return row;
  }

  private async store(trx: Transaction<Database>, items: Prepared[]): Promise<Stored> {
    // 1. Dedupe (ADR 0002). Duplicates inside the batch are dropped too.
    const unique = new Map<string, Prepared>();
    for (const p of items) unique.set(`${p.projectId}:${p.event.eventId.toLowerCase()}`, p);
    const inserted = await trx
      .insertInto('event_dedupe')
      .values(
        [...unique.values()].map((p) => ({
          project_id: p.projectId,
          event_id: p.event.eventId,
          received_at: p.receivedAt,
        })),
      )
      .onConflict((oc) => oc.columns(['project_id', 'event_id']).doNothing())
      .returning(['project_id', 'event_id'])
      .execute();
    const fresh = new Set(inserted.map((r) => `${r.project_id}:${r.event_id.toLowerCase()}`));
    const duplicates: string[] = [];
    const todo: Prepared[] = [];
    for (const p of items) {
      const key = `${p.projectId}:${p.event.eventId.toLowerCase()}`;
      if (fresh.has(key) && unique.get(key) === p) todo.push(p);
      else duplicates.push(p.job.id);
    }
    if (todo.length === 0) return { processed: [], transitions: [], alerts: 0, duplicates };

    // 2. Group by issue fingerprint; consistent lock order avoids deadlocks between workers.
    const groups = new Map<string, Group>();
    for (const p of todo) {
      const key = `${p.projectId}\u0000${p.fingerprint}`;
      const g = groups.get(key) ?? {
        key,
        projectId: p.projectId,
        fingerprint: p.fingerprint,
        items: [],
      };
      g.items.push(p);
      groups.set(key, g);
    }
    const ordered = [...groups.values()].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    );

    // 3. Fingerprint aliases (merged issues).
    const aliases = new Map<string, string>();
    const aliasRows = await trx
      .selectFrom('issue_fingerprints')
      .select(['project_id', 'fingerprint', 'issue_id'])
      .where((eb) =>
        eb.or(
          ordered.map((g) =>
            eb.and([eb('project_id', '=', g.projectId), eb('fingerprint', '=', g.fingerprint)]),
          ),
        ),
      )
      .execute();
    for (const r of aliasRows) aliases.set(`${r.project_id}\u0000${r.fingerprint}`, r.issue_id);

    // 4. One upsert per issue with the aggregated count.
    const processed: ProcessedEvent[] = [];
    const signals: AlertSignal[] = [];
    const touched = new Map<string, TouchedIssue>();
    const reopenable = new Map<string, { projectId: string; state: StateRow; items: Prepared[] }>();
    for (const g of ordered) {
      const first = g.items.reduce((a, b) => (a.occurredAt <= b.occurredAt ? a : b));
      const last = g.items.reduce((a, b) => (a.occurredAt >= b.occurredAt ? a : b));
      const n = g.items.length;
      const lastRelease = last.event.release ?? null;
      let issueId = aliases.get(g.key);
      let newIssue = false;
      let state: StateRow;
      if (issueId === undefined) {
        const row = await sql<StateRow & { id: string; inserted: boolean }>`
          INSERT INTO issues (project_id, fingerprint, fingerprint_version, fingerprint_input, type,
            title, culprit, level, first_seen, last_seen, event_count, first_release, last_release)
          VALUES (${g.projectId}, ${g.fingerprint}, ${FINGERPRINT_VERSION}, ${first.fingerprintInput},
            ${first.type}, ${first.title}, ${first.culprit}, ${first.event.level},
            ${first.occurredAt}, ${last.occurredAt}, ${n}, ${first.event.release ?? null}, ${lastRelease})
          ON CONFLICT (project_id, fingerprint) DO UPDATE SET
            event_count = issues.event_count + EXCLUDED.event_count,
            last_seen = greatest(issues.last_seen, EXCLUDED.last_seen),
            first_seen = least(issues.first_seen, EXCLUDED.first_seen),
            last_release = coalesce(EXCLUDED.last_release, issues.last_release)
          RETURNING id, (xmax = 0) AS inserted, ${sql.raw(STATE_COLUMNS)}`.execute(trx);
        const r = row.rows[0];
        if (!r) throw new Error('issue upsert returned no row');
        issueId = r.id;
        newIssue = r.inserted;
        state = r;
        if (newIssue) {
          const alias = await trx
            .insertInto('issue_fingerprints')
            .values({ project_id: g.projectId, fingerprint: g.fingerprint, issue_id: issueId })
            .onConflict((oc) => oc.doNothing())
            .returning('issue_id')
            .executeTakeFirst();
          if (!alias) {
            // A merge committed after our alias lookup: the fingerprint now belongs to another
            // issue. Drop the issue we just created and count the events there instead.
            const target = await trx
              .selectFrom('issue_fingerprints')
              .select('issue_id')
              .where('project_id', '=', g.projectId)
              .where('fingerprint', '=', g.fingerprint)
              .executeTakeFirstOrThrow();
            await trx.deleteFrom('issues').where('id', '=', issueId).execute();
            issueId = target.issue_id;
            newIssue = false;
            state = await this.bumpIssue(trx, issueId, n, last.occurredAt, lastRelease);
          }
        }
      } else {
        state = await this.bumpIssue(trx, issueId, n, last.occurredAt, lastRelease);
      }
      if (!newIssue && state.status !== 'unresolved') {
        // Several fingerprints of one batch can share a (merged) issue: the last update has
        // the final count, and all their events count.
        const seen = reopenable.get(issueId);
        reopenable.set(issueId, {
          projectId: g.projectId,
          state,
          items: [...(seen?.items ?? []), ...g.items],
        });
      }
      if (newIssue) signals.push(signal('new_issue', issueId, first, first.receivedAt));
      const latest = g.items.reduce((a, b) => (a.receivedAt >= b.receivedAt ? a : b));
      const prev = touched.get(issueId);
      if (!prev || prev.at < latest.receivedAt) {
        touched.set(issueId, { projectId: g.projectId, issueId, at: latest.receivedAt });
      }
      for (const p of g.items) {
        processed.push({
          jobId: p.job.id,
          eventId: p.event.eventId,
          projectId: p.projectId,
          issueId,
          newIssue: newIssue && p === g.items[0],
        });
      }
    }
    const issueOf = new Map(processed.map((x) => [x.jobId, x.issueId]));
    const transitions = await this.applyTransitions(trx, reopenable);

    // 5. Events.
    await trx
      .insertInto('events')
      .values(
        todo.map((p) => ({
          project_id: p.projectId,
          issue_id: issueOf.get(p.job.id) ?? '',
          event_id: p.event.eventId,
          received_at: p.receivedAt,
          occurred_at: p.occurredAt,
          release: p.event.release ?? null,
          environment: p.event.environment ?? null,
          level: p.event.level,
          payload: JSON.stringify(p.event),
        })),
      )
      .execute();

    // 6. Hourly counters and tag values, aggregated, in key order.
    const hours = new Map<string, { issue_id: string; hour: string; count: number }>();
    const tags = new Map<
      string,
      { issue_id: string; key: string; value: string; count: number; last_seen: Date }
    >();
    for (const p of todo) {
      const issueId = issueOf.get(p.job.id) ?? '';
      const hour = hourOf(p.occurredAt);
      const hk = `${issueId.padStart(20, '0')}|${hour}`;
      const h = hours.get(hk) ?? { issue_id: issueId, hour, count: 0 };
      h.count++;
      hours.set(hk, h);
      for (const [key, value] of p.tags) {
        const tk = `${issueId.padStart(20, '0')}|${key}\u0000${value}`;
        const t = tags.get(tk) ?? {
          issue_id: issueId,
          key,
          value,
          count: 0,
          last_seen: p.occurredAt,
        };
        t.count++;
        if (p.occurredAt > t.last_seen) t.last_seen = p.occurredAt;
        tags.set(tk, t);
      }
    }
    const byKey = <T>(m: Map<string, T>): T[] =>
      [...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
    await trx
      .insertInto('issue_counts_hourly')
      .values(byKey(hours))
      .onConflict((oc) =>
        oc.columns(['issue_id', 'hour']).doUpdateSet({
          count: sql`issue_counts_hourly.count + EXCLUDED.count`,
        }),
      )
      .execute();
    if (tags.size > 0) {
      await trx
        .insertInto('issue_tag_values')
        .values(byKey(tags))
        .onConflict((oc) =>
          oc.columns(['issue_id', 'key', 'value']).doUpdateSet({
            count: sql`issue_tag_values.count + EXCLUDED.count`,
            last_seen: sql`greatest(issue_tag_values.last_seen, EXCLUDED.last_seen)`,
          }),
        )
        .execute();
    }
    // 7. Alerts, in this transaction (transactional outbox: PLAN §7.4, §7.5).
    for (const tr of transitions) {
      if (tr.kind !== 'regressed') continue;
      const cause = reopenable
        .get(tr.issueId)
        ?.items.find((p) => p.receivedAt.getTime() === tr.at.getTime());
      if (cause) signals.push(signal('regression', tr.issueId, cause, tr.at));
    }
    const alerts = await queueAlerts(trx, signals, [...touched.values()]);
    return { processed, transitions, alerts, duplicates };
  }

  /** Regressions and ignore conditions (PLAN §7.4, ADR 0006), inside the batch transaction. */
  private async applyTransitions(
    trx: Transaction<Database>,
    reopenable: Map<string, { projectId: string; state: StateRow; items: Prepared[] }>,
  ): Promise<IssueTransition[]> {
    const out: IssueTransition[] = [];
    // Issue id order, like every other lock in the batch (ADR 0005).
    const ordered = [...reopenable].sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : 1));
    for (const [issueId, { projectId, state: row, items }] of ordered) {
      const state: IssueState = {
        status: row.status,
        eventCount: Number(row.event_count),
        resolvedAt: row.resolved_at,
        resolvedInRelease: row.resolved_in_release,
        ignoredUntil: row.ignored_until,
      };
      const events = items.map((p) => ({
        release: p.event.release ?? null,
        receivedAt: p.receivedAt,
        occurredAt: p.occurredAt,
      }));
      let newer: (release: string) => boolean = () => false;
      const base = state.resolvedInRelease;
      if (state.status === 'resolved' && base !== null) {
        const releases = events.flatMap((e) => (e.release === null ? [] : [e.release]));
        const firstSeen = await loadFirstSeen(trx, projectId, [base, ...releases]);
        newer = (release) => compareReleases(release, base, firstSeen) > 0;
      }
      const t = decideTransition(state, events, newer);
      if (!t) continue;
      await trx
        .updateTable('issues')
        .set({
          status: 'unresolved',
          ignored_until: null,
          resolved_at: null,
          resolved_in_release: null,
          ...(t.kind === 'regressed' ? { regressed_at: t.at } : {}),
        })
        .where('id', '=', issueId)
        .execute();
      out.push({ projectId, issueId, kind: t.kind, at: t.at });
    }
    return out;
  }
}

type Stored = Pick<BatchOutcome, 'processed' | 'transitions' | 'alerts' | 'duplicates'>;

const signal = (
  kind: AlertSignal['kind'],
  issueId: string,
  p: Prepared,
  at: Date,
): AlertSignal => ({
  kind,
  projectId: p.projectId,
  issueId,
  at,
  event: {
    eventId: p.event.eventId,
    level: p.event.level,
    environment: p.event.environment ?? null,
    release: p.event.release ?? null,
  },
});

/** Issue columns the transitions need, returned by the count updates. */
const STATE_COLUMNS = 'status, event_count, resolved_at, resolved_in_release, ignored_until';
interface StateRow {
  status: IssueStatus;
  event_count: string;
  resolved_at: Date | null;
  resolved_in_release: string | null;
  ignored_until: IgnoreCondition | null;
}
