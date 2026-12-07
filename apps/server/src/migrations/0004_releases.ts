import { sql, type Kysely } from 'kysely';

/**
 * Releases and source maps (FA-14). A release row exists once a version is first seen (event or
 * CI); source maps are stored in Postgres (one backup covers everything), keyed by the URL path
 * of the minified file they describe (`~/assets/app.js`).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE releases (
      id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      project_id  bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      version     text NOT NULL CHECK (length(version) BETWEEN 1 AND 200),
      created_at  timestamptz NOT NULL DEFAULT now(),
      UNIQUE (project_id, version)
    )`.execute(db);

  await sql`
    CREATE TABLE sourcemaps (
      id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      release_id     bigint NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
      artifact_name  text NOT NULL CHECK (length(artifact_name) BETWEEN 1 AND 1000),
      content        bytea NOT NULL,
      size           integer NOT NULL CHECK (size >= 0),
      uploaded_at    timestamptz NOT NULL DEFAULT now(),
      UNIQUE (release_id, artifact_name)
    )`.execute(db);
  // Large values are TOASTed and compressed by Postgres; source maps compress well.
  await sql`ALTER TABLE sourcemaps ALTER COLUMN content SET STORAGE EXTENDED`.execute(db);

  await sql`CREATE INDEX events_release_idx ON events (project_id, release, received_at)`.execute(
    db,
  );
}

/** Dev/test only: production is forward-only. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS events_release_idx`.execute(db);
  await sql`DROP TABLE IF EXISTS sourcemaps CASCADE`.execute(db);
  await sql`DROP TABLE IF EXISTS releases CASCADE`.execute(db);
}
