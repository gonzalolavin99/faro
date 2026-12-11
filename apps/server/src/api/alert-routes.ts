import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SINK_FILE } from '../alerts/deliver.js';
import { newWebhookSecret } from '../alerts/sender.js';
import { checkLiteral, hostExempt, SsrfError } from '../alerts/ssrf.js';
import type { AlertAction, AlertConditions, AlertRulesTable } from '../db/schema.js';
import { ApiError, notFound } from '../http-error.js';
import type { Selectable } from 'kysely';
import type { ApiOptions } from './index.js';
import { audit, idParam, parse, requireProject } from './shared.js';
import { levelSchema } from './issue-routes.js';

// ---- schemas (exported for the OpenAPI document) ----

const spikeSchema = z.object({
  count: z.number().int().min(1).max(1_000_000).describe('At least this many events…'),
  windowMinutes: z.number().int().min(1).max(1440).describe('…within this many minutes…'),
  factor: z.number().min(1).max(1000).describe('…and this many times the usual (24 h) rate'),
});

export const conditionsSchema = z
  .object({
    environment: z.string().min(1).max(200).optional(),
    minLevel: levelSchema.optional().describe('Only this level and above'),
    spike: spikeSchema.optional().describe('Required for spike rules'),
  })
  .strict();

export const actionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('webhook'),
    url: z.url({ protocol: /^https?$/ }).max(2000),
  }),
  z.object({
    type: z.literal('file'),
    file: z.string().regex(SINK_FILE, 'a file name: letters, digits, . _ -'),
  }),
]);

export const triggerSchema = z.enum(['new_issue', 'regression', 'spike']);

export const createRuleBody = z.object({
  name: z.string().trim().min(1).max(200),
  trigger: triggerSchema,
  conditions: conditionsSchema.default({}),
  action: actionSchema,
  throttleMinutes: z.number().int().min(0).max(10_080).default(60),
  enabled: z.boolean().default(true),
});

export const updateRuleBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  conditions: conditionsSchema.optional(),
  action: actionSchema.optional(),
  throttleMinutes: z.number().int().min(0).max(10_080).optional(),
  enabled: z.boolean().optional(),
  rotateSecret: z.boolean().optional().describe('Issue a new webhook secret (shown once)'),
});

export const deliveriesQuery = z.object({
  ruleId: idParam.optional(),
  before: idParam.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const ruleSchema = z.object({
  id: z.string(),
  name: z.string(),
  trigger: triggerSchema,
  conditions: conditionsSchema,
  action: actionSchema,
  throttleMinutes: z.number(),
  enabled: z.boolean(),
  createdAt: z.string(),
  secretSet: z.boolean(),
  secret: z.string().optional().describe('Webhook signing secret: only on create and rotation'),
});

// ---- helpers ----

type Row = Selectable<AlertRulesTable>;

const toRule = (r: Row, secret?: string) => ({
  id: r.id,
  name: r.name,
  trigger: r.trigger,
  conditions: r.conditions,
  action: r.action,
  throttleMinutes: r.throttle_minutes,
  enabled: r.enabled,
  createdAt: r.created_at.toISOString(),
  secretSet: r.secret !== null,
  ...(secret !== undefined ? { secret } : {}),
});

/**
 * Alert rules and their deliveries (PLAN §7.5). Owners only: webhook URLs are often secrets
 * themselves (chat incoming-webhook URLs carry a token).
 */
export function alertRoutes(app: FastifyInstance, opts: ApiOptions): void {
  const { db, config } = opts;

  const checkRule = (trigger: string, conditions: AlertConditions, action: AlertAction) => {
    if ((trigger === 'spike') !== (conditions.spike !== undefined)) {
      throw new ApiError(
        400,
        'invalid_rule',
        trigger === 'spike'
          ? 'Spike rules need conditions.spike'
          : 'conditions.spike is only for spike rules',
      );
    }
    if (action.type === 'file' && !config.alerts.fileDir) {
      throw new ApiError(
        400,
        'file_sink_disabled',
        'File sinks need FARO_ALERT_FILE_DIR on the server',
      );
    }
    if (action.type === 'webhook') {
      const u = new URL(action.url);
      if (u.username || u.password) {
        throw new ApiError(
          400,
          'invalid_url',
          'Put credentials in the URL path, not user:password@',
        );
      }
      // Obvious internal targets fail early; every delivery is checked again (DNS can change).
      const host = u.hostname.toLowerCase();
      try {
        checkLiteral(host, config.alerts);
        if (
          (host === 'localhost' || host.endsWith('.localhost')) &&
          !hostExempt(host, config.alerts)
        ) {
          throw new SsrfError(host, 'loopback');
        }
      } catch (err) {
        if (err instanceof SsrfError) throw new ApiError(400, 'blocked_url', err.message);
        throw err;
      }
    }
  };

  const loadRule = async (projectId: string, ruleId: string) => {
    const row = await db
      .selectFrom('alert_rules')
      .selectAll()
      .where('id', '=', parse(idParam, ruleId))
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    if (!row) throw notFound('Alert rule');
    return row;
  };

  type P = { Params: { projectId: string } };
  type PR = { Params: { projectId: string; ruleId: string } };

  app.get<P>('/projects/:projectId/alert-rules', async (req) => {
    await requireProject(db, req, req.params.projectId, 'manage');
    const rows = await db
      .selectFrom('alert_rules')
      .selectAll()
      .where('project_id', '=', req.params.projectId)
      .orderBy('id')
      .execute();
    return { rules: rows.map((r) => toRule(r)) };
  });

  app.post<P>('/projects/:projectId/alert-rules', async (req, reply) => {
    const { user } = await requireProject(db, req, req.params.projectId, 'manage');
    const body = parse(createRuleBody, req.body);
    checkRule(body.trigger, body.conditions as AlertConditions, body.action);
    const secret = body.action.type === 'webhook' ? newWebhookSecret() : null;
    const row = await db.transaction().execute(async (trx) => {
      const r = await trx
        .insertInto('alert_rules')
        .values({
          project_id: req.params.projectId,
          name: body.name,
          trigger: body.trigger,
          conditions: JSON.stringify(body.conditions),
          action: JSON.stringify(body.action),
          secret,
          throttle_minutes: body.throttleMinutes,
          enabled: body.enabled,
          created_by: user.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await audit(trx, {
        userId: user.id,
        projectId: req.params.projectId,
        action: 'alert_rule.create',
        target: `alert_rule:${r.id}`,
        details: { name: body.name, trigger: body.trigger, action: body.action.type },
      });
      return r;
    });
    return reply.code(201).send(toRule(row, secret ?? undefined));
  });

  app.patch<PR>('/projects/:projectId/alert-rules/:ruleId', async (req) => {
    const { user } = await requireProject(db, req, req.params.projectId, 'manage');
    const body = parse(updateRuleBody, req.body);
    const current = await loadRule(req.params.projectId, req.params.ruleId);
    const conditions = (body.conditions as AlertConditions | undefined) ?? current.conditions;
    const action = body.action ?? current.action;
    checkRule(current.trigger, conditions, action);
    const needsSecret = action.type === 'webhook' && (current.secret === null || body.rotateSecret);
    const secret = needsSecret ? newWebhookSecret() : undefined;
    const row = await db.transaction().execute(async (trx) => {
      const r = await trx
        .updateTable('alert_rules')
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.conditions !== undefined ? { conditions: JSON.stringify(conditions) } : {}),
          ...(body.action !== undefined ? { action: JSON.stringify(action) } : {}),
          ...(body.throttleMinutes !== undefined ? { throttle_minutes: body.throttleMinutes } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(secret !== undefined ? { secret } : {}),
          ...(action.type === 'file' ? { secret: null } : {}),
        })
        .where('id', '=', current.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const { rotateSecret, ...changes } = body;
      await audit(trx, {
        userId: user.id,
        projectId: req.params.projectId,
        action: 'alert_rule.update',
        target: `alert_rule:${r.id}`,
        details: { changed: Object.keys(changes), rotatedSecret: rotateSecret === true },
      });
      return r;
    });
    return toRule(row, secret);
  });

  app.delete<PR>('/projects/:projectId/alert-rules/:ruleId', async (req, reply) => {
    const { user } = await requireProject(db, req, req.params.projectId, 'manage');
    const current = await loadRule(req.params.projectId, req.params.ruleId);
    await db.transaction().execute(async (trx) => {
      await trx.deleteFrom('alert_rules').where('id', '=', current.id).execute();
      await audit(trx, {
        userId: user.id,
        projectId: req.params.projectId,
        action: 'alert_rule.delete',
        target: `alert_rule:${current.id}`,
        details: { name: current.name },
      });
    });
    return reply.code(204).send();
  });

  /** Queue a test delivery, to check a webhook or file sink end to end. */
  app.post<PR>('/projects/:projectId/alert-rules/:ruleId/test', async (req, reply) => {
    const { user } = await requireProject(db, req, req.params.projectId, 'manage');
    const rule = await loadRule(req.params.projectId, req.params.ruleId);
    const project = await db
      .selectFrom('projects')
      .select(['id', 'slug', 'name'])
      .where('id', '=', rule.project_id)
      .executeTakeFirstOrThrow();
    const row = await db.transaction().execute(async (trx) => {
      const r = await trx
        .insertInto('alert_outbox')
        .values({
          project_id: rule.project_id,
          rule_id: rule.id,
          issue_id: null,
          kind: 'test',
          payload: JSON.stringify({
            kind: 'test',
            triggeredAt: new Date().toISOString(),
            project,
            rule: { id: rule.id, name: rule.name },
            message: 'Test alert from faro: this rule can deliver.',
          }),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await audit(trx, {
        userId: user.id,
        projectId: rule.project_id,
        action: 'alert_rule.test',
        target: `alert_rule:${rule.id}`,
      });
      return r;
    });
    return reply.code(202).send({ deliveryId: row.id });
  });

  app.get<P & { Querystring: unknown }>('/projects/:projectId/alert-deliveries', async (req) => {
    await requireProject(db, req, req.params.projectId, 'manage');
    const q = parse(deliveriesQuery, req.query);
    const rows = await db
      .selectFrom('alert_outbox')
      .select([
        'id',
        'rule_id',
        'issue_id',
        'kind',
        'state',
        'attempts',
        'last_error',
        'created_at',
        'sent_at',
        'next_attempt_at',
      ])
      .where('project_id', '=', req.params.projectId)
      .$if(q.ruleId !== undefined, (b) => b.where('rule_id', '=', q.ruleId ?? ''))
      .$if(q.before !== undefined, (b) => b.where('id', '<', q.before ?? ''))
      .orderBy('id', 'desc')
      .limit(q.limit + 1)
      .execute();
    const page = rows.slice(0, q.limit);
    return {
      deliveries: page.map((d) => ({
        id: d.id,
        ruleId: d.rule_id,
        issueId: d.issue_id,
        kind: d.kind,
        state: d.state,
        attempts: d.attempts,
        lastError: d.last_error,
        createdAt: d.created_at.toISOString(),
        sentAt: d.sent_at?.toISOString() ?? null,
        nextAttemptAt: d.state === 'pending' ? d.next_attempt_at.toISOString() : null,
      })),
      nextBefore: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    };
  });
}
