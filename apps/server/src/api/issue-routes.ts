import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql, type Transaction, type Updateable } from 'kysely';
import { z } from 'zod';
import type { Database, IgnoreCondition, IssuesTable, IssueStatus } from '../db/schema.js';
import { ApiError, notFound } from '../http-error.js';
import type { ApiOptions } from './index.js';
import { newestRelease } from '../releases/order.js';
import { audit, idParam, parse, requireProject, requireUser } from './shared.js';

/** Releases compared when resolving "in next release". */
const RELEASES_CONSIDERED = 500;

// ---- schemas (exported for the OpenAPI document) ----

export const issueStatusSchema = z.enum(['unresolved', 'resolved', 'ignored']);
export const levelSchema = z.enum(['fatal', 'error', 'warning', 'info']);

export const issueListQuery = z.object({
  status: z.enum(['unresolved', 'resolved', 'ignored', 'all']).default('unresolved'),
  level: levelSchema.optional(),
  release: z.string().min(1).max(200).optional().describe('Issues seen in this release'),
  environment: z.string().min(1).max(200).optional(),
  q: z.string().trim().min(1).max(200).optional().describe('Search in title and culprit'),
  sort: z.enum(['last_seen', 'first_seen', 'events']).default('last_seen'),
  cursor: z.string().max(300).optional().describe('Opaque: `nextCursor` of the previous page'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const issueSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  type: z.string(),
  title: z.string(),
  culprit: z.string().nullable(),
  level: levelSchema,
  status: issueStatusSchema,
  firstSeen: z.string(),
  lastSeen: z.string(),
  eventCount: z.number(),
  firstRelease: z.string().nullable(),
  lastRelease: z.string().nullable(),
  resolvedInRelease: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  ignoredUntil: z
    .object({ untilEventCount: z.number().optional(), untilDate: z.string().optional() })
    .nullable(),
  regressedAt: z.string().nullable(),
  assigneeId: z.string().nullable(),
});

export const issueListResponse = z.object({
  issues: z.array(
    issueSchema.extend({
      stats24h: z.array(z.number()).length(24).describe('Events per hour, oldest first'),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export const issueDetailResponse = issueSchema.extend({
  fingerprint: z.string(),
  fingerprintVersion: z.number(),
  fingerprintInput: z.string().describe('What was hashed: explains the grouping'),
  mergedFingerprints: z.number().describe('Fingerprints merged into this issue'),
  latestEvent: z.record(z.string(), z.unknown()).nullable(),
});

export const eventListQuery = z.object({
  cursor: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const eventListResponse = z.object({
  events: z.array(
    z.object({
      eventId: z.string(),
      receivedAt: z.string(),
      occurredAt: z.string(),
      release: z.string().nullable(),
      environment: z.string().nullable(),
      level: levelSchema,
      message: z.string().nullable(),
      userId: z.string().nullable(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export const countsQuery = z.object({ range: z.enum(['24h', '7d', '30d', '90d']).default('24h') });
export const countsResponse = z.object({
  interval: z.enum(['hour', 'day']),
  points: z.array(z.object({ time: z.string(), count: z.number() })),
});

export const tagsQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) });
export const tagsResponse = z.object({
  tags: z.array(
    z.object({
      key: z.string(),
      total: z.number(),
      values: z.array(z.object({ value: z.string(), count: z.number(), lastSeen: z.string() })),
    }),
  ),
});

export const statusBody = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('resolved'),
    inNextRelease: z
      .boolean()
      .default(false)
      .describe('Only events from a release newer than the latest one known re-open it'),
  }),
  z.object({
    status: z.literal('ignored'),
    untilEvents: z.number().int().min(1).max(1_000_000_000).optional().describe('N more events'),
    untilDate: z.iso.datetime({ offset: true }).optional(),
  }),
  z.object({ status: z.literal('unresolved') }),
]);

export const assignBody = z.object({ assigneeId: idParam.nullable() });

export const mergeBody = z.object({
  issueIds: z.array(idParam).min(2).max(50),
  into: idParam.optional().describe('Issue to keep (default: the first of issueIds)'),
});

// ---- helpers ----

interface Cursor {
  sort: string;
  value: string;
  id: string;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.sort, c.value, c.id])).toString('base64url');
}

function decodeCursor(raw: string | undefined, sort: string): Cursor | undefined {
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(v) &&
      v.length === 3 &&
      v[0] === sort &&
      typeof v[1] === 'string' &&
      typeof v[2] === 'string' &&
      /^\d+$/.test(v[2])
    ) {
      return { sort, value: v[1], id: v[2] };
    }
  } catch {
    // fall through
  }
  throw new ApiError(400, 'invalid_cursor', 'Invalid cursor (it must come from the same query)');
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const iso = (d: Date | null) => (d === null ? null : d.toISOString());

type IssueRow = Awaited<ReturnType<typeof selectIssue>>;
const selectIssue = (db: ApiOptions['db'], id: string) =>
  db.selectFrom('issues').selectAll().where('id', '=', id).executeTakeFirst();

function toIssue(r: NonNullable<IssueRow>) {
  return {
    id: r.id,
    projectId: r.project_id,
    type: r.type,
    title: r.title,
    culprit: r.culprit,
    level: r.level,
    status: r.status,
    firstSeen: r.first_seen.toISOString(),
    lastSeen: r.last_seen.toISOString(),
    eventCount: Number(r.event_count),
    firstRelease: r.first_release,
    lastRelease: r.last_release,
    resolvedInRelease: r.resolved_in_release,
    resolvedAt: iso(r.resolved_at),
    ignoredUntil: r.ignored_until,
    regressedAt: iso(r.regressed_at),
    assigneeId: r.assignee_id,
  };
}

const isRetryable = (err: unknown) => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === '40P01' || code === '40001'; // deadlock, serialization failure
};

/**
 * Issues API (PLAN §9). Every member of a project can read and triage its issues (status,
 * assignment, merge); actions are recorded in the audit log.
 */
export function issueRoutes(app: FastifyInstance, opts: ApiOptions): void {
  const { db } = opts;

  /** Load an issue the user may see; 404 otherwise (never leak other projects' issues). */
  const requireIssue = async (req: FastifyRequest, rawId: string) => {
    requireUser(req); // 401 before any lookup
    const id = parse(idParam, rawId);
    const issue = await selectIssue(db, id);
    if (!issue) throw notFound('Issue');
    try {
      const { user } = await requireProject(db, req, issue.project_id, 'read');
      return { issue, user };
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw notFound('Issue');
      throw err;
    }
  };

  app.get<{ Params: { projectId: string }; Querystring: unknown }>(
    '/projects/:projectId/issues',
    async (req) => {
      await requireProject(db, req, req.params.projectId, 'read');
      const q = parse(issueListQuery, req.query);
      const cursor = decodeCursor(q.cursor, q.sort);
      const column = { last_seen: 'last_seen', first_seen: 'first_seen', events: 'event_count' }[
        q.sort
      ] as 'last_seen' | 'first_seen' | 'event_count';

      let query = db
        .selectFrom('issues as i')
        .selectAll('i')
        .where('i.project_id', '=', req.params.projectId);
      if (q.status !== 'all') query = query.where('i.status', '=', q.status);
      if (q.level) query = query.where('i.level', '=', q.level);
      if (q.q) {
        const pattern = `%${likeEscape(q.q)}%`;
        query = query.where((eb) =>
          eb.or([eb('i.title', 'ilike', pattern), eb('i.culprit', 'ilike', pattern)]),
        );
      }
      for (const [key, value] of [
        ['release', q.release],
        ['environment', q.environment],
      ] as const) {
        if (value === undefined) continue;
        query = query.where((eb) =>
          eb.exists(
            eb
              .selectFrom('issue_tag_values as t')
              .select(sql`1`.as('one'))
              .whereRef('t.issue_id', '=', 'i.id')
              .where('t.key', '=', key)
              .where('t.value', '=', value),
          ),
        );
      }
      if (cursor) {
        const v = column === 'event_count' ? cursor.value : new Date(cursor.value);
        query = query.where(sql<boolean>`(${sql.ref(`i.${column}`)}, i.id) < (${v}, ${cursor.id})`);
      }
      const rows = await query
        .orderBy(`i.${column}`, 'desc')
        .orderBy('i.id', 'desc')
        .limit(q.limit + 1)
        .execute();
      const page = rows.slice(0, q.limit);

      // Sparklines: events per hour over the last 24 hours, for the whole page in one query.
      const now = new Date();
      const startHour = new Date(
        Math.floor(now.getTime() / 3_600_000) * 3_600_000 - 23 * 3_600_000,
      );
      const stats = new Map<string, number[]>(page.map((r) => [r.id, Array<number>(24).fill(0)]));
      if (page.length > 0) {
        const counts = await db
          .selectFrom('issue_counts_hourly')
          .select(['issue_id', 'hour', 'count'])
          .where(
            'issue_id',
            'in',
            page.map((r) => r.id),
          )
          .where('hour', '>=', startHour)
          .execute();
        for (const c of counts) {
          const i = Math.round((c.hour.getTime() - startHour.getTime()) / 3_600_000);
          const arr = stats.get(c.issue_id);
          if (arr && i >= 0 && i < 24) arr[i] = (arr[i] ?? 0) + c.count;
        }
      }
      const last = page.at(-1);
      return {
        issues: page.map((r) => ({ ...toIssue(r), stats24h: stats.get(r.id) ?? [] })),
        nextCursor:
          rows.length > q.limit && last
            ? encodeCursor({
                sort: q.sort,
                value: column === 'event_count' ? last.event_count : last[column].toISOString(),
                id: last.id,
              })
            : null,
      };
    },
  );

  /** Issue counts per status (the dashboard's tabs). */
  app.get<{ Params: { projectId: string } }>('/projects/:projectId/issues/summary', async (req) => {
    await requireProject(db, req, req.params.projectId, 'read');
    const rows = await db
      .selectFrom('issues')
      .select(['status', (eb) => eb.fn.countAll<string>().as('n')])
      .where('project_id', '=', req.params.projectId)
      .groupBy('status')
      .execute();
    const out: Record<IssueStatus, number> = { unresolved: 0, resolved: 0, ignored: 0 };
    for (const r of rows) out[r.status] = Number(r.n);
    return out;
  });

  app.get<{ Params: { issueId: string } }>('/issues/:issueId', async (req) => {
    const { issue } = await requireIssue(req, req.params.issueId);
    const [latest, aliases] = await Promise.all([
      db
        .selectFrom('events')
        .select('payload')
        .where('issue_id', '=', issue.id)
        .orderBy('received_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst(),
      db
        .selectFrom('issue_fingerprints')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('issue_id', '=', issue.id)
        .executeTakeFirstOrThrow(),
    ]);
    return {
      ...toIssue(issue),
      fingerprint: issue.fingerprint,
      fingerprintVersion: issue.fingerprint_version,
      fingerprintInput: issue.fingerprint_input,
      mergedFingerprints: Math.max(0, Number(aliases.n) - 1),
      latestEvent: (latest?.payload as Record<string, unknown> | undefined) ?? null,
    };
  });

  app.get<{ Params: { issueId: string }; Querystring: unknown }>(
    '/issues/:issueId/events',
    async (req) => {
      const { issue } = await requireIssue(req, req.params.issueId);
      const q = parse(eventListQuery, req.query);
      const cursor = decodeCursor(q.cursor, 'events');
      let query = db
        .selectFrom('events')
        .select([
          'id',
          'event_id',
          'received_at',
          'occurred_at',
          'release',
          'environment',
          'level',
          sql<string | null>`coalesce(payload->'exception'->>'message', payload->>'message')`.as(
            'message',
          ),
          sql<string | null>`payload->'user'->>'id'`.as('user_id'),
        ])
        .where('issue_id', '=', issue.id)
        .where('project_id', '=', issue.project_id);
      if (cursor) {
        query = query.where(
          sql<boolean>`(received_at, id) < (${new Date(cursor.value)}, ${cursor.id})`,
        );
      }
      const rows = await query
        .orderBy('received_at', 'desc')
        .orderBy('id', 'desc')
        .limit(q.limit + 1)
        .execute();
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        events: page.map((e) => ({
          eventId: e.event_id,
          receivedAt: e.received_at.toISOString(),
          occurredAt: e.occurred_at.toISOString(),
          release: e.release,
          environment: e.environment,
          level: e.level,
          message: e.message,
          userId: e.user_id,
        })),
        nextCursor:
          rows.length > q.limit && last
            ? encodeCursor({ sort: 'events', value: last.received_at.toISOString(), id: last.id })
            : null,
      };
    },
  );

  app.get<{ Params: { issueId: string; eventId: string } }>(
    '/issues/:issueId/events/:eventId',
    async (req) => {
      const { issue } = await requireIssue(req, req.params.issueId);
      const eventId = parse(z.uuid(), req.params.eventId);
      const row = await db
        .selectFrom('events')
        .select(['payload', 'received_at'])
        .where('project_id', '=', issue.project_id)
        .where('event_id', '=', eventId)
        .where('issue_id', '=', issue.id)
        .executeTakeFirst();
      if (!row) throw notFound('Event');
      return { receivedAt: row.received_at.toISOString(), event: row.payload };
    },
  );

  app.get<{ Params: { issueId: string }; Querystring: unknown }>(
    '/issues/:issueId/counts',
    async (req) => {
      const { issue } = await requireIssue(req, req.params.issueId);
      const { range } = parse(countsQuery, req.query);
      const hourly = range === '24h' || range === '7d';
      const hours = { '24h': 24, '7d': 168, '30d': 720, '90d': 2160 }[range];
      const step = hourly ? '1 hour' : '1 day';
      const unit = hourly ? 'hour' : 'day';
      const rows = await sql<{ time: Date; count: string }>`
        WITH series AS (
          SELECT generate_series(
            date_trunc(${unit}, now() AT TIME ZONE 'UTC') - (${hourly ? hours - 1 : hours / 24 - 1} * ${sql.raw(`interval '${step}'`)}),
            date_trunc(${unit}, now() AT TIME ZONE 'UTC'),
            ${sql.raw(`interval '${step}'`)}
          ) AT TIME ZONE 'UTC' AS time
        )
        SELECT s.time, coalesce(sum(c.count), 0)::text AS count
        FROM series s
        LEFT JOIN issue_counts_hourly c
          ON c.issue_id = ${issue.id}
         AND c.hour >= s.time AND c.hour < s.time + ${sql.raw(`interval '${step}'`)}
        GROUP BY s.time
        ORDER BY s.time`.execute(db);
      return {
        interval: unit,
        points: rows.rows.map((r) => ({ time: r.time.toISOString(), count: Number(r.count) })),
      };
    },
  );

  app.get<{ Params: { issueId: string }; Querystring: unknown }>(
    '/issues/:issueId/tags',
    async (req) => {
      const { issue } = await requireIssue(req, req.params.issueId);
      const { limit } = parse(tagsQuery, req.query);
      const rows = await sql<{
        key: string;
        value: string;
        count: string;
        last_seen: Date;
        total: string;
      }>`
        SELECT key, value, count::text, last_seen, total::text FROM (
          SELECT key, value, count, last_seen,
                 sum(count) OVER (PARTITION BY key) AS total,
                 row_number() OVER (PARTITION BY key ORDER BY count DESC, value) AS rank
          FROM issue_tag_values WHERE issue_id = ${issue.id}
        ) t WHERE rank <= ${limit}
        ORDER BY key, count DESC, value`.execute(db);
      const tags = new Map<
        string,
        { key: string; total: number; values: { value: string; count: number; lastSeen: string }[] }
      >();
      for (const r of rows.rows) {
        const t = tags.get(r.key) ?? { key: r.key, total: Number(r.total), values: [] };
        t.values.push({
          value: r.value,
          count: Number(r.count),
          lastSeen: r.last_seen.toISOString(),
        });
        tags.set(r.key, t);
      }
      return { tags: [...tags.values()] };
    },
  );

  app.post<{ Params: { issueId: string } }>('/issues/:issueId/status', async (req) => {
    const { issue, user } = await requireIssue(req, req.params.issueId);
    const body = parse(statusBody, req.body);
    const updated = await db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('issues')
        .select(['event_count'])
        .where('id', '=', issue.id)
        .forUpdate()
        .executeTakeFirst();
      if (!current) throw notFound('Issue');
      let set: Updateable<IssuesTable>;
      let details: Record<string, unknown> = {};
      if (body.status === 'resolved') {
        let inRelease: string | null = null;
        if (body.inNextRelease) {
          // The newest release by release order (semver, else first seen; ADR 0006) among the
          // most recently seen ones: a hotfix of an old line must not become the baseline.
          const recent = await trx
            .selectFrom('releases')
            .select(['version', 'created_at', 'id'])
            .where('project_id', '=', issue.project_id)
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .limit(RELEASES_CONSIDERED)
            .execute();
          const seen = new Map(recent.map((r) => [r.version, { at: r.created_at, id: r.id }]));
          const latest = newestRelease(
            recent.map((r) => r.version),
            (v) => seen.get(v),
          );
          if (latest === undefined) {
            throw new ApiError(400, 'no_release', 'This project has no release yet');
          }
          inRelease = latest;
          details = { inRelease };
        }
        set = {
          status: 'resolved',
          resolved_at: new Date(),
          resolved_in_release: inRelease,
          ignored_until: null,
        };
      } else if (body.status === 'ignored') {
        const until: IgnoreCondition = {};
        if (body.untilEvents !== undefined)
          until.untilEventCount = Number(current.event_count) + body.untilEvents;
        if (body.untilDate !== undefined) until.untilDate = new Date(body.untilDate).toISOString();
        details = { ...until };
        set = {
          status: 'ignored',
          ignored_until: Object.keys(until).length > 0 ? JSON.stringify(until) : null,
          resolved_at: null,
          resolved_in_release: null,
        };
      } else {
        set = {
          status: 'unresolved',
          ignored_until: null,
          resolved_at: null,
          resolved_in_release: null,
        };
      }
      const row = await trx
        .updateTable('issues')
        .set(set)
        .where('id', '=', issue.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const action = {
        resolved: 'issue.resolve',
        ignored: 'issue.ignore',
        unresolved: 'issue.reopen',
      }[body.status];
      await audit(trx, {
        userId: user.id,
        projectId: issue.project_id,
        action,
        target: `issue:${issue.id}`,
        details,
      });
      return row;
    });
    return toIssue(updated);
  });

  app.patch<{ Params: { issueId: string } }>('/issues/:issueId', async (req) => {
    const { issue, user } = await requireIssue(req, req.params.issueId);
    const body = parse(assignBody, req.body);
    if (body.assigneeId !== null) {
      const member = await db
        .selectFrom('project_members as m')
        .innerJoin('users as u', 'u.id', 'm.user_id')
        .select('u.id')
        .where('m.project_id', '=', issue.project_id)
        .where('m.user_id', '=', body.assigneeId)
        .where('u.disabled_at', 'is', null)
        .executeTakeFirst();
      if (!member) {
        throw new ApiError(400, 'not_a_member', 'The assignee must be a member of the project');
      }
    }
    return db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('issues')
        .set({ assignee_id: body.assigneeId })
        .where('id', '=', issue.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await audit(trx, {
        userId: user.id,
        projectId: issue.project_id,
        action: 'issue.assign',
        target: `issue:${issue.id}`,
        details: { assigneeId: body.assigneeId },
      });
      return toIssue(row);
    });
  });

  /**
   * Merge issues into one: fingerprints, events, counters and tag values move to the kept
   * issue; the others are deleted. Future events with their fingerprints join the kept issue.
   */
  app.post('/issues/merge', async (req) => {
    const body = parse(mergeBody, req.body);
    const ids = [...new Set(body.issueIds)];
    const into = body.into ?? ids[0] ?? '';
    if (!ids.includes(into)) ids.push(into);
    if (ids.length < 2) throw new ApiError(400, 'invalid_request', 'Give at least two issues');
    const rows = await db
      .selectFrom('issues')
      .select(['id', 'project_id'])
      .where('id', 'in', ids)
      .execute();
    if (rows.length !== ids.length) throw notFound('Issue');
    const projectIds = new Set(rows.map((r) => r.project_id));
    if (projectIds.size !== 1) {
      throw new ApiError(400, 'different_projects', 'Only issues of one project can be merged');
    }
    const projectId = rows[0]?.project_id ?? '';
    let user;
    try {
      ({ user } = await requireProject(db, req, projectId, 'read'));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw notFound('Issue');
      throw err;
    }
    const sources = ids.filter((id) => id !== into);

    for (let attempt = 1; ; attempt++) {
      try {
        const merged = await db
          .transaction()
          .execute((trx) => merge(trx, projectId, into, sources));
        await audit(db, {
          userId: user.id,
          projectId,
          action: 'issue.merge',
          target: `issue:${into}`,
          details: { merged: sources },
        });
        return toIssue(merged);
      } catch (err) {
        // The worker may hold the same rows: retry a deadlock instead of failing the user.
        if (attempt < 3 && isRetryable(err)) continue;
        throw err;
      }
    }
  });
}

async function merge(
  trx: Transaction<Database>,
  projectId: string,
  into: string,
  sources: string[],
): Promise<NonNullable<IssueRow>> {
  const all = [into, ...sources];
  const locked = await trx
    .selectFrom('issues')
    .selectAll()
    .where('id', 'in', all)
    .orderBy('id')
    .forUpdate()
    .execute();
  if (locked.length !== all.length) throw notFound('Issue'); // deleted meanwhile
  const first = locked.reduce((a, b) => (a.first_seen <= b.first_seen ? a : b));
  const last = locked.reduce((a, b) => (a.last_seen >= b.last_seen ? a : b));
  const total = locked.reduce((n, r) => n + BigInt(r.event_count), 0n);

  await trx
    .updateTable('issue_fingerprints')
    .set({ issue_id: into })
    .where('issue_id', 'in', sources)
    .execute();
  await trx
    .updateTable('events')
    .set({ issue_id: into })
    .where('project_id', '=', projectId)
    .where('issue_id', 'in', sources)
    .execute();
  await sql`
    INSERT INTO issue_counts_hourly (issue_id, hour, count)
    SELECT ${into}, hour, sum(count) FROM issue_counts_hourly
    WHERE issue_id IN (${sql.join(sources)}) GROUP BY hour ORDER BY hour
    ON CONFLICT (issue_id, hour) DO UPDATE SET count = issue_counts_hourly.count + EXCLUDED.count`.execute(
    trx,
  );
  await sql`
    INSERT INTO issue_tag_values (issue_id, key, value, count, last_seen)
    SELECT ${into}, key, value, sum(count), max(last_seen) FROM issue_tag_values
    WHERE issue_id IN (${sql.join(sources)}) GROUP BY key, value ORDER BY key, value
    ON CONFLICT (issue_id, key, value) DO UPDATE SET
      count = issue_tag_values.count + EXCLUDED.count,
      last_seen = greatest(issue_tag_values.last_seen, EXCLUDED.last_seen)`.execute(trx);
  await trx.deleteFrom('issues').where('id', 'in', sources).execute();
  return trx
    .updateTable('issues')
    .set({
      event_count: total.toString(),
      first_seen: first.first_seen,
      last_seen: last.last_seen,
      first_release: first.first_release,
      last_release: last.last_release,
    })
    .where('id', '=', into)
    .returningAll()
    .executeTakeFirstOrThrow();
}
