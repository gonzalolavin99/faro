import { sql, type Transaction } from 'kysely';
import type { AlertKind, Database, IssueLevel } from '../db/schema.js';
import { isSpike, matchesFilters, type RuleRow } from './rules.js';

/** Something a batch did that can trigger a rule. */
export interface AlertSignal {
  kind: 'new_issue' | 'regression';
  projectId: string;
  issueId: string;
  /** When it happened (the event's receive time: deterministic, fake-clock testable). */
  at: Date;
  event: { eventId: string; level: IssueLevel; environment: string | null; release: string | null };
}

/** An issue that received events in the batch (spike candidates). */
export interface TouchedIssue {
  projectId: string;
  issueId: string;
  /** Latest receive time in the batch. */
  at: Date;
}

interface Pending {
  rule: RuleRow;
  issueId: string;
  kind: AlertKind;
  at: Date;
  extra: Record<string, unknown>;
}

/**
 * Write the alerts a batch triggers to `alert_outbox`, in the batch's transaction
 * (transactional outbox, PLAN §7.4): an alert exists iff its events were committed. The
 * throttle (one alert per rule and issue per window) is one atomic upsert, so concurrent
 * batches cannot both fire. Returns the number of alerts written.
 */
export async function queueAlerts(
  trx: Transaction<Database>,
  signals: AlertSignal[],
  touched: TouchedIssue[],
): Promise<number> {
  const projectIds = [...new Set([...signals, ...touched].map((s) => s.projectId))];
  if (projectIds.length === 0) return 0;
  const rules = (await trx
    .selectFrom('alert_rules')
    .select(['id', 'project_id', 'name', 'trigger', 'conditions', 'throttle_minutes'])
    .where('project_id', 'in', projectIds)
    .where('enabled', '=', true)
    .orderBy('id')
    .execute()) as RuleRow[];
  if (rules.length === 0) return 0;

  const pending: Pending[] = [];
  for (const s of signals) {
    for (const rule of rules) {
      if (rule.project_id !== s.projectId || rule.trigger !== s.kind) continue;
      if (!matchesFilters(rule.conditions, s.event)) continue;
      pending.push({ rule, issueId: s.issueId, kind: s.kind, at: s.at, extra: { event: s.event } });
    }
  }

  const spikeRules = rules.filter((r) => r.trigger === 'spike' && r.conditions.spike);
  if (spikeRules.length > 0) {
    const levels = new Map(
      (
        await trx
          .selectFrom('issues')
          .select(['id', 'level'])
          .where(
            'id',
            'in',
            touched.map((t) => t.issueId),
          )
          .execute()
      ).map((r) => [r.id, r.level]),
    );
    for (const t of touched) {
      for (const rule of spikeRules) {
        const spike = rule.conditions.spike;
        const level = levels.get(t.issueId);
        if (!spike || rule.project_id !== t.projectId || level === undefined) continue;
        // Level filters on the issue; environment filters the counted events.
        const { minLevel } = rule.conditions;
        if (minLevel && !matchesFilters({ minLevel }, { level, environment: null })) continue;
        // Cheap check first: recently fired → skip the counting queries during the spike.
        const last = await trx
          .selectFrom('alert_throttle')
          .select('last_fired_at')
          .where('rule_id', '=', rule.id)
          .where('issue_id', '=', t.issueId)
          .executeTakeFirst();
        if (
          last &&
          last.last_fired_at.getTime() > t.at.getTime() - rule.throttle_minutes * 60_000
        ) {
          continue;
        }
        const env = rule.conditions.environment;
        const from = new Date(t.at.getTime() - spike.windowMinutes * 60_000);
        const inWindow = await trx
          .selectFrom('events')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('issue_id', '=', t.issueId)
          .where('received_at', '>', from)
          .where('received_at', '<=', t.at)
          .$if(env !== undefined, (q) => q.where('environment', '=', env ?? ''))
          .executeTakeFirstOrThrow();
        const day = await trx
          .selectFrom('issue_counts_hourly')
          .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('count'), sql<string>`0`).as('n'))
          .where('issue_id', '=', t.issueId)
          .where('hour', '>', new Date(t.at.getTime() - 24 * 3_600_000))
          .executeTakeFirstOrThrow();
        const n = Number(inWindow.n);
        const r = isSpike(spike, n, Number(day.n));
        if (r.spike) {
          pending.push({
            rule,
            issueId: t.issueId,
            kind: 'spike',
            at: t.at,
            extra: {
              spike: {
                count: n,
                windowMinutes: spike.windowMinutes,
                baselinePerWindow: r.baselinePerWindow,
              },
            },
          });
        }
      }
    }
  }
  if (pending.length === 0) return 0;

  // Throttle, in (rule, issue) order like every other lock of the batch (ADR 0005).
  pending.sort((a, b) =>
    a.rule.id === b.rule.id
      ? Number(BigInt(a.issueId) - BigInt(b.issueId))
      : Number(BigInt(a.rule.id) - BigInt(b.rule.id)),
  );
  const fire: Pending[] = [];
  const seen = new Set<string>();
  for (const p of pending) {
    const key = `${p.rule.id}:${p.issueId}`;
    if (seen.has(key)) continue; // one alert per rule and issue per batch
    seen.add(key);
    const cutoff = new Date(p.at.getTime() - p.rule.throttle_minutes * 60_000);
    const won = await sql<{ rule_id: string }>`
      INSERT INTO alert_throttle (rule_id, issue_id, last_fired_at)
      VALUES (${p.rule.id}, ${p.issueId}, ${p.at})
      ON CONFLICT (rule_id, issue_id) DO UPDATE SET last_fired_at = EXCLUDED.last_fired_at
      WHERE alert_throttle.last_fired_at <= ${cutoff}
      RETURNING rule_id`.execute(trx);
    if (won.rows.length > 0) fire.push(p);
  }
  if (fire.length === 0) return 0;

  const issueIds = [...new Set(fire.map((p) => p.issueId))];
  const issues = new Map(
    (
      await trx
        .selectFrom('issues as i')
        .innerJoin('projects as p', 'p.id', 'i.project_id')
        .select([
          'i.id',
          'i.title',
          'i.culprit',
          'i.level',
          'i.status',
          'i.event_count',
          'i.first_seen',
          'i.last_seen',
          'i.first_release',
          'i.last_release',
          'p.id as project_id',
          'p.slug',
          'p.name',
        ])
        .where('i.id', 'in', issueIds)
        .execute()
    ).map((r) => [r.id, r]),
  );
  const rows = fire.flatMap((p) => {
    const i = issues.get(p.issueId);
    if (!i) return [];
    return [
      {
        project_id: i.project_id,
        rule_id: p.rule.id,
        issue_id: i.id,
        kind: p.kind,
        next_attempt_at: p.at,
        payload: JSON.stringify({
          kind: p.kind,
          triggeredAt: p.at.toISOString(),
          project: { id: i.project_id, slug: i.slug, name: i.name },
          rule: { id: p.rule.id, name: p.rule.name },
          issue: {
            id: i.id,
            title: i.title,
            culprit: i.culprit,
            level: i.level,
            status: i.status,
            eventCount: Number(i.event_count),
            firstSeen: i.first_seen.toISOString(),
            lastSeen: i.last_seen.toISOString(),
            firstRelease: i.first_release,
            lastRelease: i.last_release,
          },
          ...p.extra,
        }),
      },
    ];
  });
  if (rows.length > 0) await trx.insertInto('alert_outbox').values(rows).execute();
  return rows.length;
}
