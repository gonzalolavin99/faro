import { sql, type Kysely } from 'kysely';

/**
 * Alerts (FA-20, PLAN §7.5): rules per project, a transactional outbox written by the worker in
 * the same transaction as the events that triggered it, and a throttle row per (rule, issue).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE alert_rules (
      id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      project_id        bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
      trigger           text NOT NULL CHECK (trigger IN ('new_issue', 'regression', 'spike')),
      -- { environment?, minLevel?, spike?: { count, windowMinutes, factor } }
      conditions        jsonb NOT NULL DEFAULT '{}',
      -- { type: 'webhook', url } | { type: 'file', file }
      action            jsonb NOT NULL,
      -- HMAC key of webhook deliveries (needed in clear to sign; shown once to the owner).
      secret            text,
      throttle_minutes  integer NOT NULL DEFAULT 60 CHECK (throttle_minutes BETWEEN 0 AND 10080),
      enabled           boolean NOT NULL DEFAULT true,
      created_at        timestamptz NOT NULL DEFAULT now(),
      created_by        bigint REFERENCES users(id) ON DELETE SET NULL
    )`.execute(db);
  await sql`CREATE INDEX alert_rules_project_idx ON alert_rules (project_id) WHERE enabled`.execute(
    db,
  );

  await sql`
    CREATE TABLE alert_outbox (
      id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      project_id       bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      rule_id          bigint NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
      -- Merges delete issues: the payload is a snapshot and stays deliverable.
      issue_id         bigint REFERENCES issues(id) ON DELETE SET NULL,
      kind             text NOT NULL CHECK (kind IN ('new_issue', 'regression', 'spike', 'test')),
      payload          jsonb NOT NULL,
      state            text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed')),
      attempts         integer NOT NULL DEFAULT 0,
      next_attempt_at  timestamptz NOT NULL DEFAULT now(),
      locked_until     timestamptz,
      last_error       text,
      created_at       timestamptz NOT NULL DEFAULT now(),
      sent_at          timestamptz
    )`.execute(db);
  await sql`
    CREATE INDEX alert_outbox_due_idx ON alert_outbox (next_attempt_at, id)
    WHERE state = 'pending'`.execute(db);
  await sql`CREATE INDEX alert_outbox_project_idx ON alert_outbox (project_id, id DESC)`.execute(
    db,
  );

  await sql`
    CREATE TABLE alert_throttle (
      rule_id        bigint NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
      issue_id       bigint NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
      last_fired_at  timestamptz NOT NULL,
      PRIMARY KEY (rule_id, issue_id)
    )`.execute(db);
}

/** Dev/test only: production is forward-only. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS alert_throttle`.execute(db);
  await sql`DROP TABLE IF EXISTS alert_outbox`.execute(db);
  await sql`DROP TABLE IF EXISTS alert_rules`.execute(db);
}
