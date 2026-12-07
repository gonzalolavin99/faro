import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { parseStack } from '@faro/grouping';
import type { FaroEvent } from '@faro/protocol';
import { build } from 'esbuild';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventJobPayload } from '../src/ingest/index.js';
import { ProjectCache } from '../src/ingest/index.js';
import { createProject, generateApiToken } from '../src/projects.js';
import type { Job } from '../src/queue/index.js';
import { ByteLru } from '../src/sourcemaps/lru.js';
import {
  artifactCandidates,
  Symbolicator,
  type SymbolicatedFrame,
} from '../src/sourcemaps/symbolicate.js';
import { EventProcessor, REPROCESS_JOB_KIND, reprocessRelease } from '../src/worker/index.js';
import { buildTestApp, createUser } from './helpers/api.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from './helpers/db.js';

describe('ByteLru', () => {
  it('evicts least recently used entries by bytes', () => {
    const lru = new ByteLru<string, string>(100);
    lru.set('a', 'A', 40);
    lru.set('b', 'B', 40);
    expect(lru.get('a')).toBe('A'); // a is now the most recent
    lru.set('c', 'C', 40); // evicts b
    expect(lru.has('b')).toBe(false);
    expect(lru.has('a') && lru.has('c')).toBe(true);
    expect(lru.bytes).toBe(80);
    lru.set('huge', 'H', 101); // bigger than the cache: not stored, nothing evicted
    expect(lru.has('huge')).toBe(false);
    expect(lru.size).toBe(2);
  });

  it('expires entries', () => {
    let now = 0;
    const lru = new ByteLru<string, null>(100, () => now);
    lru.set('miss', null, 1, 1_000);
    expect(lru.get('miss')).toBeNull();
    now = 1_000;
    expect(lru.get('miss')).toBeUndefined();
    expect(lru.bytes).toBe(0);
  });
});

describe('artifactCandidates', () => {
  it('maps a frame URL to the names it may have been uploaded under', () => {
    expect(artifactCandidates('https://cdn.example/assets/app.3f9a.js?v=2#x')).toEqual([
      'https://cdn.example/assets/app.3f9a.js',
      '~/assets/app.3f9a.js',
    ]);
    expect(artifactCandidates('/srv/app/index.js')).toEqual([]);
    expect(artifactCandidates('webpack:///./src/a.js')).toEqual([]);
  });
});

const FIXTURE = {
  'src/cart.ts': `export interface Item {
  price: number;
}

export function computeTotal(items: Item[]): number {
  if (items.length === 0) {
    throw new TypeError('cart is empty');
  }
  return items.reduce((sum, item) => sum + item.price, 0);
}
`,
  'src/checkout.ts': `import { computeTotal, type Item } from './cart';

export function checkout(items: Item[]): { total: number } {
  const total = computeTotal(items);
  return { total };
}
`,
  'src/main.ts': `import { checkout } from './checkout';

export function run(): unknown {
  return checkout([]);
}
`,
};
const SCRIPT_URL = 'https://shop.example/assets/app.min.js';

describe.skipIf(!hasTestDb)('source maps (esbuild fixture)', () => {
  let t: TestDatabase;
  let app: FastifyInstance;
  let dir: string;
  let js: string;
  let map: string;
  let projectId: string;
  let publicKey: string;
  let token: string;
  let seq = 0;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'faro-sm-'));
    await mkdir(join(dir, 'src'));
    for (const [file, code] of Object.entries(FIXTURE)) await writeFile(join(dir, file), code);
    const out = await build({
      entryPoints: [join(dir, 'src/main.ts')],
      bundle: true,
      minify: true,
      format: 'iife',
      globalName: 'app',
      sourcemap: 'external',
      outfile: join(dir, 'dist/app.min.js'),
      write: false,
    });
    js = out.outputFiles.find((f) => f.path.endsWith('.js'))?.text ?? '';
    map = out.outputFiles.find((f) => f.path.endsWith('.map'))?.text ?? '';

    t = await createTestDatabase();
    app = buildTestApp(t.url, t.db, {
      FARO_SOURCEMAP_MAX_FILE_MB: String(64 / 1024),
      FARO_SOURCEMAP_MAX_RELEASE_MB: String(100 / 1024),
    });
    const p = await createProject(t.db, { slug: 'shop', name: 'Shop' });
    projectId = p.id;
    publicKey = p.publicKey;
    const g = generateApiToken();
    token = g.token;
    await t.db
      .insertInto('api_tokens')
      .values({
        project_id: projectId,
        token_hash: g.hash,
        scopes: ['sourcemaps:write', 'releases:write'],
        label: 'ci',
        created_by: null,
      })
      .execute();
  });
  afterAll(async () => {
    await app.close();
    await t.drop();
    await rm(dir, { recursive: true, force: true });
  });

  /** Run the minified bundle as if served from SCRIPT_URL and capture the browser-style event. */
  const crash = (release: string): FaroEvent => {
    const ctx: { app?: { run(): unknown } } = {};
    runInNewContext(js, ctx, { filename: SCRIPT_URL });
    let error: Error | undefined;
    try {
      ctx.app?.run();
    } catch (err) {
      error = err as Error;
    }
    const parsed = parseStack(error?.stack ?? '');
    return {
      v: 1,
      eventId: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      platform: 'browser',
      level: 'error',
      release,
      exception: {
        type: 'TypeError',
        message: error?.message ?? '',
        stack: parsed.frames
          .filter((f) => f.file === SCRIPT_URL)
          .map((f) => ({ ...f, inApp: true })),
      },
      sdk: { name: 'test', version: '0' },
    };
  };

  const upload = (
    release: string,
    name: string,
    body: string | Buffer,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/releases/${encodeURIComponent(release)}/sourcemaps?name=${encodeURIComponent(name)}`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      payload: body,
    });

  const processor = () =>
    new EventProcessor(
      t.db,
      new ProjectCache(t.db, 0),
      () => new Date(),
      new Symbolicator(t.db, { cacheBytes: 10_000_000 }),
    );

  const job = (event: FaroEvent, kind = 'event.process', payload?: unknown): Job => {
    seq++;
    const p: EventJobPayload = { projectId, receivedAt: new Date().toISOString(), event };
    return {
      id: `j${String(seq)}`,
      kind,
      payload: payload ?? p,
      attempts: 1,
      maxAttempts: 5,
      lease: `${String(seq)}:1`,
    };
  };

  const storedFrames = async (eventId: string) => {
    const row = await t.db
      .selectFrom('events')
      .select(['payload', 'issue_id'])
      .where('event_id', '=', eventId)
      .executeTakeFirstOrThrow();
    return {
      frames: (row.payload as FaroEvent).exception?.stack as SymbolicatedFrame[],
      issueId: row.issue_id,
    };
  };

  it('the fixture really is minified', () => {
    expect(js).not.toContain('computeTotal');
    expect(JSON.parse(map)).toMatchObject({
      version: 3,
      names: expect.arrayContaining(['computeTotal']) as unknown,
    });
  });

  it('resolves file, line, column and function names before fingerprinting', async () => {
    const r = await upload('web@1.0.0', '~/assets/app.min.js', map);
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({
      release: 'web@1.0.0',
      name: '~/assets/app.min.js',
      replaced: false,
    });

    const event = crash('web@1.0.0');
    expect(event.exception?.stack[0]?.function).not.toBe('computeTotal');
    const out = await processor().process([job(event)]);
    expect(out.failures.size).toBe(0);

    const { frames, issueId } = await storedFrames(event.eventId);
    expect(frames.slice(0, 2).map((f) => [f.file, f.line, f.function])).toEqual([
      ['../src/cart.ts', 7, 'computeTotal'],
      ['../src/checkout.ts', 4, 'checkout'],
    ]);
    expect(frames[0]?.column).toBe(11); // `new TypeError(...)` after `throw `
    expect(frames[0]?.minified).toMatchObject({ file: SCRIPT_URL, line: 1 });
    expect(frames[0]?.unresolved).toBeUndefined();

    const issue = await t.db
      .selectFrom('issues')
      .select(['culprit', 'fingerprint_input'])
      .where('id', '=', issueId)
      .executeTakeFirstOrThrow();
    expect(issue.culprit).toContain('computeTotal');
    expect(issue.fingerprint_input).toContain('src/cart.ts');
    // The release was recorded when first seen.
    const rel = await t.db
      .selectFrom('releases')
      .select('version')
      .where('project_id', '=', projectId)
      .execute();
    expect(rel.map((r) => r.version)).toContain('web@1.0.0');
  });

  it('keeps minified frames, marked unresolved, when no map matches; never fails the event', async () => {
    const event = crash('web@0.9.0');
    const out = await processor().process([job(event)]);
    expect(out.failures.size).toBe(0);
    const { frames } = await storedFrames(event.eventId);
    expect(frames[0]).toMatchObject({ file: SCRIPT_URL, unresolved: true });
  });

  it('re-symbolicates recent events after upload, without moving them between issues', async () => {
    const event = crash('web@2.0.0');
    await processor().process([job(event)]);
    const before = await storedFrames(event.eventId);
    expect(before.frames[0]?.unresolved).toBe(true);

    const sym = new Symbolicator(t.db, { cacheBytes: 10_000_000 });
    // Warm the negative cache, as a running worker would have.
    await sym.symbolicate(projectId, event);
    expect((await upload('web@2.0.0', SCRIPT_URL, map)).statusCode).toBe(201);
    const r = await reprocessRelease(t.db, sym, {
      projectId,
      release: 'web@2.0.0',
      since: new Date(Date.now() - 3_600_000).toISOString(),
    });
    expect(r).toEqual({ scanned: 1, updated: 1 });

    const after = await storedFrames(event.eventId);
    expect(after.frames[0]).toMatchObject({ file: '../src/cart.ts', function: 'computeTotal' });
    expect(after.issueId).toBe(before.issueId);
    // Idempotent: a second pass changes nothing.
    expect(
      await reprocessRelease(t.db, sym, {
        projectId,
        release: 'web@2.0.0',
        since: new Date(0).toISOString(),
      }),
    ).toEqual({ scanned: 1, updated: 0 });
  });

  it('uploads enqueue a (debounced) re-symbolication job the worker handles', async () => {
    const queued = await t.db
      .selectFrom('jobs')
      .select(['kind', 'payload'])
      .where('kind', '=', REPROCESS_JOB_KIND)
      .execute();
    expect(queued.map((j) => (j.payload as { release: string }).release).sort()).toEqual([
      'web@1.0.0',
      'web@2.0.0',
    ]);
    const p = processor();
    const failures = await p.handleBatch([
      job(crash('web@1.0.0'), REPROCESS_JOB_KIND, queued[0]?.payload),
    ]);
    expect(failures.size).toBe(0);
  });

  it('accepts gzip uploads and replaces an existing map', async () => {
    const r = await upload('web@1.0.0', '~/assets/app.min.js', gzipSync(map), {
      'content-encoding': 'gzip',
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ replaced: true, size: Buffer.byteLength(map) });
    const list = await app.inject({
      url: `/api/v1/projects/${projectId}/releases/web%401.0.0/sourcemaps`,
      headers: { authorization: `Bearer ${token}` },
    });
    // The token lacks project:read.
    expect(list.statusCode).toBe(403);
  });

  it('refuses the public ingest key, other projects, bad scopes and anonymous uploads', async () => {
    const withAuth = (authorization: string | undefined) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/projects/${projectId}/releases/web%401.0.0/sourcemaps?name=~/a.js`,
        headers: {
          'content-type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        payload: map,
      });
    const ingestKey = await withAuth(`Bearer ${publicKey}`);
    expect(ingestKey.statusCode).toBe(401);
    expect(ingestKey.json()).toMatchObject({ error: { code: 'wrong_key_type' } });
    expect((await withAuth(undefined)).statusCode).toBe(403); // no CSRF header, no token

    const other = await createProject(t.db, { slug: 'other', name: 'Other' });
    const g = generateApiToken();
    await t.db
      .insertInto('api_tokens')
      .values({
        project_id: other.id,
        token_hash: g.hash,
        scopes: ['sourcemaps:write'],
        label: 'x',
        created_by: null,
      })
      .execute();
    expect((await withAuth(`Bearer ${g.token}`)).statusCode).toBe(404);

    const ro = generateApiToken();
    await t.db
      .insertInto('api_tokens')
      .values({
        project_id: projectId,
        token_hash: ro.hash,
        scopes: ['project:read'],
        label: 'ro',
        created_by: null,
      })
      .execute();
    expect((await withAuth(`Bearer ${ro.token}`)).statusCode).toBe(403);
  });

  it('validates the map and the artifact name', async () => {
    const bad = await upload('web@1.0.0', '~/x.js', '{"version":2}');
    expect(bad.json()).toMatchObject({ error: { code: 'invalid_sourcemap' } });
    expect((await upload('web@1.0.0', '~/x.js', 'not json')).statusCode).toBe(400);
    const name = await upload('web@1.0.0', 'app.js', map);
    expect(name.statusCode).toBe(400);
  });

  it('enforces the per-file and per-release size caps', async () => {
    const big = (kb: number) =>
      JSON.stringify({ version: 3, sources: [], names: [], mappings: 'A'.repeat(kb * 1024) });
    expect((await upload('web@3', '~/huge.js', big(70))).statusCode).toBe(413);
    expect((await upload('web@3', '~/a.js', big(60))).statusCode).toBe(201);
    const second = await upload('web@3', '~/b.js', big(50));
    expect(second.statusCode).toBe(413);
    expect(second.json()).toMatchObject({ error: { code: 'release_too_large' } });
    // Replacing a.js with a smaller map is allowed: it does not count against itself.
    expect((await upload('web@3', '~/a.js', big(50))).statusCode).toBe(200);
  });

  it('creates releases with a token or an owner session and lists them for members', async () => {
    const viaToken = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { version: 'web@4.0.0' },
    });
    expect(viaToken.statusCode).toBe(201);
    const again = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/releases`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { version: 'web@4.0.0' },
    });
    expect(again.statusCode).toBe(200);

    const admin = await createUser(t.db, { email: 'admin@example.com', isAdmin: true });
    const list = await app.inject({
      url: `/api/v1/projects/${projectId}/releases?limit=2`,
      headers: { cookie: admin.cookie },
    });
    expect(list.statusCode).toBe(200);
    const body = list.json<{
      releases: { version: string; sourcemaps: number }[];
      nextBefore: string | null;
    }>();
    expect(body.releases.map((r) => r.version)).toEqual(['web@4.0.0', 'web@3']);
    expect(body.releases[1]?.sourcemaps).toBe(1);
    expect(body.nextBefore).not.toBeNull();

    const maps = await app.inject({
      url: `/api/v1/projects/${projectId}/releases/web%401.0.0/sourcemaps`,
      headers: { cookie: admin.cookie },
    });
    expect(maps.json()).toMatchObject({ sourcemaps: [{ name: '~/assets/app.min.js' }] });
  });
});
