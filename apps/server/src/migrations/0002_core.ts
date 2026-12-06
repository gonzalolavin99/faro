import { sql, type Kysely } from 'kysely';

/**
 * Core schema (FA-07): projects, keys, tokens, issues, fingerprints, partitioned events,
 * dedupe, counters and the Postgres job queue. Users, members and sessions arrive with auth
 * (FA-15); `issues.assignee_id` gets its foreign key then.
 * Design notes: docs/adr/0002-event-dedupe-on-partitioned-tables.md.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // Trusted extension since PostgreSQL 13: the database owner can create it.
  await sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`.execute(db);

  await sql`
    CREATE TABLE projects (
      id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
      settings    jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`.execute(db);

  await sql`
    CREATE TABLE project_keys (
      id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      project_id  bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      public_key  text NOT NULL UNIQUE,
      label       text NOT NULL DEFAULT 'default',
      created_at  timestamptz NOT NULL DEFAULT now(),
      revoked_at  timestamptz
    )`.execute(db);
  await sql`CREATE INDEX project_keys_project_idx ON project_keys (project_id)`.execute(db);

  await sql`
    CREATE TABLE api_tokens (
      id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      project_id    bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      token_hash    bytea NOT NULL UNIQUE,
      scopes        text[] NOT NULL CHECK (cardinality(scopes) > 0),
      label         text NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now(),
      last_used_at  timestamptz,
      revoked_at    timestamptz
    )`.execute(db);
  await sql`CREATE INDEX api_tokens_project_idx ON api_tokens (project_id)`.execute(db);

  await sql`
    CREATE TABLE issues (
      id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      project_id           bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      fingerprint          text NOT NULL,
      fingerprint_version  smallint NOT NULL,
      fingerprint_input    text NOT NULL,
      type                 text NOT NULL,
      title                text NOT NULL,
      culprit              text,
      level                text NOT NULL CHECK (level IN ('fatal', 'error', 'warning', 'info')),
      status               text NOT NULL DEFAULT 'unresolved'
                             CHECK (status IN ('unresolved', 'resolved', 'ignored')),
      first_seen           timestamptz NOT NULL,
      last_seen            timestamptz NOT NULL,
      event_count          bigint NOT NULL DEFAULT 0 CHECK (event_count >= 0),
      first_release        text,
      last_release         text,
      resolved_in_release  text,
      resolved_at          timestamptz,
      ignored_until        jsonb,
      regressed_at         timestamptz,
      assignee_id          bigint,
      UNIQUE (project_id, fingerprint)
    )`.execute(db);
  await sql`CREATE INDEX issues_list_idx ON issues (project_id, status, last_seen DESC, id DESC)`.execute(
    db,
  );
  await sql`CREATE INDEX issues_title_trgm_idx ON issues USING gin (title gin_trgm_ops)`.execute(
    db,
  );

  // Every fingerprint that maps to an issue, including the issue's own and merged ones.
  await sql`
    CREATE TABLE issue_fingerprints (
      project_id   bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      fingerprint  text NOT NULL,
      issue_id     bigint NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
      created_at   timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (project_id, fingerprint)
    )`.execute(db);
  await sql`CREATE INDEX issue_fingerprints_issue_idx ON issue_fingerprints (issue_id)`.execute(db);

  // Partitioned by day on received_at (server clock). Partitions are created by
  // ensureEventPartitions(); there is deliberately no DEFAULT partition (see ADR 0002).
  await sql`
    CREATE TABLE events (
      id           bigserial,
      project_id   bigint NOT NULL,
      issue_id     bigint NOT NULL,
      event_id     uuid NOT NULL,
      received_at  timestamptz NOT NULL,
      occurred_at  timestamptz NOT NULL,
      release      text,
      environment  text,
      level        text NOT NULL,
      payload      jsonb NOT NULL,
      PRIMARY KEY (id, received_at)
    ) PARTITION BY RANGE (received_at)`.execute(db);
  await sql`CREATE INDEX events_issue_idx ON events (issue_id, received_at DESC)`.execute(db);
  await sql`CREATE INDEX events_project_event_idx ON events (project_id, event_id)`.execute(db);

  // Idempotency: one row per (project, eventId) for the retention window.
  await sql`
    CREATE TABLE event_dedupe (
      project_id   bigint NOT NULL,
      event_id     uuid NOT NULL,
      received_at  timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (project_id, event_id)
    )`.execute(db);
  await sql`CREATE INDEX event_dedupe_received_idx ON event_dedupe (received_at)`.execute(db);

  await sql`
    CREATE TABLE issue_counts_hourly (
      issue_id  bigint NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
      hour      timestamptz NOT NULL CHECK (date_trunc('hour', hour) = hour),
      count     integer NOT NULL CHECK (count >= 0),
      PRIMARY KEY (issue_id, hour)
    )`.execute(db);

  await sql`
    CREATE TABLE issue_tag_values (
      issue_id   bigint NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
      key        text NOT NULL,
      value      text NOT NULL,
      count      bigint NOT NULL CHECK (count >= 0),
      last_seen  timestamptz NOT NULL,
      PRIMARY KEY (issue_id, key, value)
    )`.execute(db);

  // Postgres queue (FA-08). Acked jobs are deleted; dead jobs stay for inspection.
  await sql`
    CREATE TABLE jobs (
      id            bigserial PRIMARY KEY,
      queue         text NOT NULL DEFAULT 'default',
      kind          text NOT NULL,
      payload       jsonb NOT NULL,
      run_after     timestamptz NOT NULL DEFAULT now(),
      attempts      integer NOT NULL DEFAULT 0,
      max_attempts  integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
      locked_until  timestamptz,
      locked_by     text,
      last_error    text,
      dead_at       timestamptz,
      created_at    timestamptz NOT NULL DEFAULT now()
    )`.execute(db);
  await sql`CREATE INDEX jobs_ready_idx ON jobs (queue, run_after) WHERE dead_at IS NULL`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of [
    'jobs',
    'issue_tag_values',
    'issue_counts_hourly',
    'event_dedupe',
    'events',
    'issue_fingerprints',
    'issues',
    'api_tokens',
    'project_keys',
    'projects',
  ]) {
    await sql`DROP TABLE IF EXISTS ${sql.table(table)} CASCADE`.execute(db);
  }
}
