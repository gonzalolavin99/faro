import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '@faro/cli';
import { loadConfig } from '../../../apps/server/src/config.js';
import { createProject, generateApiToken } from '../../../apps/server/src/projects.js';
import { startServer, type RunningServer } from '../../../apps/server/src/server.js';
import {
  createTestDatabase,
  hasTestDb,
  type TestDatabase,
} from '../../../apps/server/test/helpers/db.js';

/** FA-14b: build an app with esbuild, upload its maps with faro-cli to a real server. */
describe.skipIf(!hasTestDb)('faro-cli against a real server', () => {
  let t: TestDatabase;
  let server: RunningServer;
  let dir: string;
  let env: Record<string, string>;
  let projectId: string;

  const cli = async (argv: string[], extraEnv: Record<string, string> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(argv, {
      env: { ...env, ...extraEnv },
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      cwd: dir,
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'faro-cli-e2e-'));
    await mkdir(join(dir, 'src'));
    await writeFile(
      join(dir, 'src/main.ts'),
      `export async function main() { const m = await import('./lazy'); return m.lazy(); }\n`,
    );
    await writeFile(
      join(dir, 'src/lazy.ts'),
      `export function lazy(): never { throw new Error('lazy'); }\n`,
    );
    await build({
      entryPoints: [join(dir, 'src/main.ts')],
      bundle: true,
      splitting: true,
      format: 'esm',
      minify: true,
      sourcemap: 'linked',
      outdir: join(dir, 'dist/assets'),
      entryNames: '[name]-[hash]',
      chunkNames: 'chunks/[name]-[hash]',
    });
    await writeFile(join(dir, 'dist/assets/orphan.js.map'), '{}');

    t = await createTestDatabase();
    const config = loadConfig({
      FARO_DATABASE_URL: t.url,
      FARO_LOG_LEVEL: 'silent',
      FARO_HOST: '127.0.0.1',
      FARO_PORT: '0',
      FARO_ROLES: 'ingest,api',
    });
    server = await startServer(config);
    const p = await createProject(t.db, { slug: 'web', name: 'Web' });
    projectId = p.id;
    const g = generateApiToken();
    await t.db
      .insertInto('api_tokens')
      .values({
        project_id: p.id,
        token_hash: g.hash,
        scopes: ['releases:write', 'sourcemaps:write'],
        label: 'ci',
        created_by: null,
      })
      .execute();
    env = {
      FARO_URL: server.url,
      FARO_PROJECT: p.id,
      FARO_TOKEN: g.token,
      FARO_CLI_BACKOFF_MS: '1',
    };
  });
  afterAll(async () => {
    await server.close();
    await t.drop();
    await rm(dir, { recursive: true, force: true });
  });

  it('creates a release (idempotent)', async () => {
    expect(await cli(['releases', 'new', 'web@1.2.0'])).toMatchObject({
      code: 0,
      out: 'created release web@1.2.0',
    });
    expect(await cli(['releases', 'new', 'web@1.2.0'])).toMatchObject({
      code: 0,
      out: 'release web@1.2.0 already exists',
    });
  });

  it('uploads every map of the build under the URL prefix and reports unmatched maps', async () => {
    const r = await cli(
      [
        'sourcemaps',
        'upload',
        '--release',
        'web@1.2.0',
        '--url-prefix',
        '~/assets',
        'dist/assets',
      ].map((a) => (a === 'dist/assets' ? join(dir, a) : a)),
    );
    expect(r.code).toBe(0);
    expect(r.err).toContain('orphan.js.map is not referenced by any .js file');
    expect(r.out).toMatch(/2\/2 source maps for release web@1\.2\.0, 1 warning/);

    const rows = await t.db
      .selectFrom('sourcemaps as s')
      .innerJoin('releases as r', 'r.id', 's.release_id')
      .select(['s.artifact_name'])
      .where('r.project_id', '=', projectId)
      .where('r.version', '=', 'web@1.2.0')
      .orderBy('s.artifact_name')
      .execute();
    expect(rows.map((r) => r.artifact_name)).toEqual([
      expect.stringMatching(/^~\/assets\/chunks\/lazy-\w+\.js$/),
      expect.stringMatching(/^~\/assets\/main-\w+\.js$/),
    ]);

    // Again: maps are replaced, and --strict turns warnings into a failure.
    const again = await cli([
      'sourcemaps',
      'upload',
      '-r',
      'web@1.2.0',
      '--url-prefix',
      '~/assets',
      '--strict',
      join(dir, 'dist/assets'),
    ]);
    expect(again.out).toContain('replaced ~/assets/main-');
    expect(again.code).toBe(1);
  });

  it('dry-run lists what would be uploaded without credentials', async () => {
    const r = await cli(
      ['sourcemaps', 'upload', '--release', 'x', '--dry-run', join(dir, 'dist')],
      { FARO_TOKEN: '' },
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain('would upload ~/assets/main-');
  });

  it('explains configuration mistakes', async () => {
    const ingestKey = await cli(['releases', 'new', 'v'], { FARO_TOKEN: 'fpk_public' });
    expect(ingestKey).toMatchObject({ code: 2 });
    expect(ingestKey.err).toContain('public ingest key');
    expect((await cli(['releases', 'new', 'v'], { FARO_URL: '' })).err).toContain(
      'missing environment: FARO_URL',
    );
    const badToken = await cli(['releases', 'new', 'v'], { FARO_TOKEN: generateApiToken().token });
    expect(badToken).toMatchObject({ code: 1 });
    expect(badToken.err).toContain('HTTP 401');
    expect((await cli(['sourcemaps', 'upload', join(dir, 'dist')])).err).toContain(
      '--release is required',
    );
    expect(
      (await cli(['sourcemaps', 'upload', '-r', 'v', '--url-prefix', 'assets', join(dir, 'dist')]))
        .code,
    ).toBe(2);
    expect((await cli(['nope'])).code).toBe(2);
    expect((await cli(['--help'])).out).toContain('faro-cli sourcemaps upload');
  });
});
