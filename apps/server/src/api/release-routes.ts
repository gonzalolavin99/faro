import { gunzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { ApiError } from '../http-error.js';
import { REPROCESS_JOB_KIND, type ReprocessJobPayload } from '../worker/reprocess.js';
import type { ApiOptions } from './index.js';
import { actorUserId, audit, idParam, parse, requireProjectOrToken, type Actor } from './shared.js';

export const versionSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\s]+$/, 'must not contain whitespace');
const artifactSchema = z
  .string()
  .max(1000)
  .regex(/^(~\/|https?:\/\/)\S+$/, 'must be a URL or start with ~/ (e.g. ~/assets/app.js)')
  .transform((n) => n.replace(/[?#].*$/, ''));
export const releaseListQuery = z.object({
  before: idParam.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** Re-symbolication covers events received in the last day (PLAN §7.2). */
const REPROCESS_WINDOW_MS = 24 * 3_600_000;
/** Uploads of one release within this window share one re-symbolication job. */
const REPROCESS_DEBOUNCE_MS = 30_000;

type R = { Params: { projectId: string; version: string } };

/** Get or create a release; returns whether it was created. */
async function upsertRelease(
  db: Db,
  projectId: string,
  version: string,
): Promise<{ id: string; createdAt: Date; created: boolean }> {
  const inserted = await db
    .insertInto('releases')
    .values({ project_id: projectId, version })
    .onConflict((oc) => oc.columns(['project_id', 'version']).doNothing())
    .returning(['id', 'created_at'])
    .executeTakeFirst();
  if (inserted) return { id: inserted.id, createdAt: inserted.created_at, created: true };
  const row = await db
    .selectFrom('releases')
    .select(['id', 'created_at'])
    .where('project_id', '=', projectId)
    .where('version', '=', version)
    .executeTakeFirstOrThrow();
  return { id: row.id, createdAt: row.created_at, created: false };
}

function validateSourceMap(buf: Buffer): void {
  let map: unknown;
  try {
    map = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new ApiError(400, 'invalid_sourcemap', 'The body is not valid JSON');
  }
  const m = map as { version?: unknown; mappings?: unknown; sources?: unknown; sections?: unknown };
  const ok =
    typeof map === 'object' &&
    map !== null &&
    m.version === 3 &&
    ((typeof m.mappings === 'string' && Array.isArray(m.sources)) || Array.isArray(m.sections));
  if (!ok) {
    throw new ApiError(400, 'invalid_sourcemap', 'Not a version 3 source map (mappings, sources)');
  }
}

/**
 * Releases and source maps. Uploads come from CI with a secret API token (`sourcemaps:write`);
 * the public ingest key is refused (ADR 0004). Owners can also use the dashboard session.
 */
export function releaseRoutes(app: FastifyInstance, opts: ApiOptions): Promise<void> {
  const { db, config, queue } = opts;
  const lastReprocess = new Map<string, number>();

  // Source maps are uploaded as the raw body (optionally gzip): one request per file.
  app.removeContentTypeParser(['application/json']);
  app.addContentTypeParser(
    '*',
    { parseAs: 'buffer', bodyLimit: config.sourcemapMaxFileBytes },
    (_req, body, done) => {
      done(null, body);
    },
  );
  const jsonBody = (body: unknown): unknown => {
    if (!Buffer.isBuffer(body) || body.length === 0) return {};
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      throw new ApiError(400, 'invalid_json', 'Body is not valid JSON');
    }
  };

  const scheduleReprocess = async (projectId: string, version: string) => {
    if (!queue) return;
    const key = `${projectId}\0${version}`;
    const now = Date.now();
    if (now - (lastReprocess.get(key) ?? 0) < REPROCESS_DEBOUNCE_MS) return;
    if (lastReprocess.size > 10_000) lastReprocess.clear();
    lastReprocess.set(key, now);
    const payload: ReprocessJobPayload = {
      projectId,
      release: version,
      since: new Date(now - REPROCESS_WINDOW_MS).toISOString(),
    };
    // Delayed, so every file of one CLI upload lands before the pass runs.
    await queue.enqueue([{ kind: REPROCESS_JOB_KIND, payload, delayMs: REPROCESS_DEBOUNCE_MS }]);
  };

  const auditUpload = (
    actor: Actor,
    projectId: string,
    action: string,
    target: string,
    details: Record<string, unknown>,
  ) =>
    audit(db, {
      userId: actorUserId(actor),
      projectId,
      action,
      target,
      details: { ...details, via: actor.kind },
    });

  app.get<{ Params: { projectId: string }; Querystring: unknown }>(
    '/projects/:projectId/releases',
    async (req) => {
      await requireProjectOrToken(db, req, req.params.projectId, {
        access: 'read',
        scope: 'project:read',
      });
      const q = parse(releaseListQuery, req.query);
      const rows = await db
        .selectFrom('releases as r')
        .leftJoin('sourcemaps as s', 's.release_id', 'r.id')
        .select((eb) => [
          'r.id',
          'r.version',
          'r.created_at',
          eb.fn.count<string>('s.id').as('sourcemaps'),
          eb.fn.coalesce(eb.fn.sum<string>('s.size'), sql<string>`0`).as('bytes'),
        ])
        .where('r.project_id', '=', req.params.projectId)
        .$if(q.before !== undefined, (qb) => qb.where('r.id', '<', q.before ?? '0'))
        .groupBy(['r.id', 'r.version', 'r.created_at'])
        .orderBy('r.id', 'desc')
        .limit(q.limit + 1)
        .execute();
      const page = rows.slice(0, q.limit);
      return {
        releases: page.map((r) => ({
          id: r.id,
          version: r.version,
          createdAt: r.created_at,
          sourcemaps: Number(r.sourcemaps),
          sourcemapBytes: Number(r.bytes),
        })),
        nextBefore: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/projects/:projectId/releases',
    async (req, reply) => {
      const actor = await requireProjectOrToken(db, req, req.params.projectId, {
        access: 'manage',
        scope: 'releases:write',
      });
      const body = parse(z.object({ version: versionSchema }), jsonBody(req.body));
      const r = await upsertRelease(db, req.params.projectId, body.version);
      if (r.created) {
        await auditUpload(actor, req.params.projectId, 'release.create', `release:${r.id}`, {
          version: body.version,
        });
      }
      return reply
        .code(r.created ? 201 : 200)
        .send({ id: r.id, version: body.version, createdAt: r.createdAt, created: r.created });
    },
  );

  app.get<R>('/projects/:projectId/releases/:version/sourcemaps', async (req) => {
    await requireProjectOrToken(db, req, req.params.projectId, {
      access: 'read',
      scope: 'project:read',
    });
    const version = parse(versionSchema, req.params.version);
    const rows = await db
      .selectFrom('sourcemaps as s')
      .innerJoin('releases as r', 'r.id', 's.release_id')
      .select(['s.id', 's.artifact_name', 's.size', 's.uploaded_at'])
      .where('r.project_id', '=', req.params.projectId)
      .where('r.version', '=', version)
      .orderBy('s.artifact_name')
      .execute();
    return {
      sourcemaps: rows.map((s) => ({
        id: s.id,
        name: s.artifact_name,
        size: s.size,
        uploadedAt: s.uploaded_at,
      })),
    };
  });

  /** Upload (or replace) the map of one minified file: `?name=~/assets/app.js`, body = map JSON. */
  app.put<R & { Querystring: { name?: unknown } }>(
    '/projects/:projectId/releases/:version/sourcemaps',
    async (req, reply) => {
      const actor = await requireProjectOrToken(db, req, req.params.projectId, {
        access: 'manage',
        scope: 'sourcemaps:write',
      });
      const projectId = req.params.projectId;
      const version = parse(versionSchema, req.params.version);
      const name = parse(artifactSchema, req.query.name);
      let content = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const encoding = req.headers['content-encoding'];
      if (encoding === 'gzip') {
        try {
          content = gunzipSync(content, { maxOutputLength: config.sourcemapMaxFileBytes });
        } catch {
          throw new ApiError(413, 'file_too_large', 'Source map is too large or not valid gzip');
        }
      } else if (encoding !== undefined && encoding !== 'identity') {
        throw new ApiError(415, 'unsupported_encoding', `Unsupported encoding: ${encoding}`);
      }
      if (content.length > config.sourcemapMaxFileBytes) {
        throw new ApiError(413, 'file_too_large', 'Source map is too large');
      }
      validateSourceMap(content);

      const release = await upsertRelease(db, projectId, version);
      const replaced = await db.transaction().execute(async (trx) => {
        // Serialize uploads of one release so the size cap cannot be raced.
        await trx
          .selectFrom('releases')
          .select('id')
          .where('id', '=', release.id)
          .forUpdate()
          .execute();
        const others = await trx
          .selectFrom('sourcemaps')
          .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('size'), sql<string>`0`).as('total'))
          .where('release_id', '=', release.id)
          .where('artifact_name', '!=', name)
          .executeTakeFirstOrThrow();
        if (Number(others.total) + content.length > config.sourcemapMaxReleaseBytes) {
          throw new ApiError(
            413,
            'release_too_large',
            'Source maps for this release exceed the size cap',
          );
        }
        const existing = await trx
          .deleteFrom('sourcemaps')
          .where('release_id', '=', release.id)
          .where('artifact_name', '=', name)
          .returning('id')
          .executeTakeFirst();
        await trx
          .insertInto('sourcemaps')
          .values({ release_id: release.id, artifact_name: name, content, size: content.length })
          .execute();
        return existing !== undefined;
      });
      await auditUpload(actor, projectId, 'sourcemap.upload', `release:${release.id}`, {
        version,
        name,
        size: content.length,
        replaced,
      });
      await scheduleReprocess(projectId, version);
      return reply
        .code(replaced ? 200 : 201)
        .send({ release: version, name, size: content.length, replaced });
    },
  );

  return Promise.resolve();
}
