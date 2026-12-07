import { sql, type Kysely } from 'kysely';

/**
 * Auth and project administration (FA-15): users, sessions, project members and the audit log.
 * Also gives `issues.assignee_id` its foreign key (announced in 0002).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE users (
      id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      email          text NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
      name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
      password_hash  text NOT NULL,
      is_admin       boolean NOT NULL DEFAULT false,
      created_at     timestamptz NOT NULL DEFAULT now(),
      disabled_at    timestamptz
    )`.execute(db);
  await sql`CREATE UNIQUE INDEX users_email_idx ON users (email)`.execute(db);

  // Only a SHA-256 of the session id is stored: a database leak does not leak live sessions.
  await sql`
    CREATE TABLE sessions (
      id_hash       bytea PRIMARY KEY,
      user_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at    timestamptz NOT NULL DEFAULT now(),
      last_seen_at  timestamptz NOT NULL DEFAULT now(),
      expires_at    timestamptz NOT NULL
    )`.execute(db);
  await sql`CREATE INDEX sessions_user_idx ON sessions (user_id)`.execute(db);
  await sql`CREATE INDEX sessions_expires_idx ON sessions (expires_at)`.execute(db);

  await sql`
    CREATE TABLE project_members (
      project_id  bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role        text NOT NULL CHECK (role IN ('owner', 'member')),
      created_at  timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (project_id, user_id)
    )`.execute(db);
  await sql`CREATE INDEX project_members_user_idx ON project_members (user_id)`.execute(db);

  // Kept when the actor or the project goes away: the log outlives what it describes.
  await sql`
    CREATE TABLE audit_log (
      id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id     bigint REFERENCES users(id) ON DELETE SET NULL,
      project_id  bigint REFERENCES projects(id) ON DELETE SET NULL,
      action      text NOT NULL,
      target      text,
      details     jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`.execute(db);
  await sql`CREATE INDEX audit_log_project_idx ON audit_log (project_id, id DESC)`.execute(db);

  await sql`ALTER TABLE api_tokens ADD COLUMN created_by bigint REFERENCES users(id) ON DELETE SET NULL`.execute(
    db,
  );
  await sql`
    ALTER TABLE issues ADD CONSTRAINT issues_assignee_fk
      FOREIGN KEY (assignee_id) REFERENCES users(id) ON DELETE SET NULL`.execute(db);
}

/** Dev/test only: production is forward-only. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE issues DROP CONSTRAINT IF EXISTS issues_assignee_fk`.execute(db);
  await sql`ALTER TABLE api_tokens DROP COLUMN IF EXISTS created_by`.execute(db);
  for (const table of ['audit_log', 'project_members', 'sessions', 'users']) {
    await sql`DROP TABLE IF EXISTS ${sql.table(table)} CASCADE`.execute(db);
  }
}
