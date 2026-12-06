import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as faro from '@faro/sdk-node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../server/src/config.js';
import { createProject } from '../../server/src/projects.js';
import { startServer, type RunningServer } from '../../server/src/server.js';
import { createTestDatabase, hasTestDb, type TestDatabase } from '../../server/test/helpers/db.js';
import { scenarios } from '../src/scenarios.js';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');

/**
 * First end-to-end test (FA-12): demo app + real SDK → real faro server (ingest + queue +
 * worker) → issues in PostgreSQL.
 */
describe.skipIf(!hasTestDb)('demo → faro end to end', () => {
  let t: TestDatabase;
  let server: RunningServer;
  let dsn: string;
  let projectId: string;

  const issues = () =>
    t.db
      .selectFrom('issues')
      .selectAll()
      .where('project_id', '=', projectId)
      .orderBy('id')
      .execute();

  const waitFor = async <T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    let v = await fn();
    while (!ok(v) && Date.now() < deadline) {
      await sleep(50);
      v = await fn();
    }
    return v;
  };

  beforeAll(async () => {
    t = await createTestDatabase({ migrate: false });
    server = await startServer(
      loadConfig({
        FARO_DATABASE_URL: t.url,
        FARO_HOST: '127.0.0.1',
        FARO_PORT: '0',
        FARO_LOG_LEVEL: 'silent',
        FARO_WORKER_CONCURRENCY: '2',
      }),
    );
    const p = await createProject(t.db, {
      slug: 'demo',
      name: 'Demo',
      settings: { roots: [repoRoot] },
    });
    projectId = p.id;
    const url = new URL(server.url);
    dsn = `http://${p.publicKey}@${url.host}/${p.id}`;
  });

  afterAll(async () => {
    await faro.close();
    await server.close();
    await t.drop();
  });

  it('turns captured errors into grouped issues with de-duplicated counts', async () => {
    faro.init({ dsn, release: 'demo@1.0.0', environment: 'test', captureUnhandled: false });
    for (const run of [scenarios.type, scenarios.type, scenarios.range, scenarios.payment]) {
      try {
        run();
      } catch (err) {
        faro.captureException(err);
      }
    }
    faro.captureMessage('Demo checkout took 12s', 'warning');
    faro.captureMessage('Demo checkout took 15s', 'warning');
    expect(await faro.flush(5_000)).toBe(true);

    const list = await waitFor(
      issues,
      (l) => l.reduce((n, i) => n + Number(i.event_count), 0) === 6,
    );
    const byType = Object.fromEntries(list.map((i) => [i.type, i]));
    expect(Object.keys(byType).sort()).toEqual([
      'Message',
      'PaymentDeclinedError',
      'RangeError',
      'TypeError',
    ]);

    expect(byType.TypeError).toMatchObject({
      event_count: '2',
      culprit: 'readUserEmail (apps/demo/src/scenarios.ts)',
      first_release: 'demo@1.0.0',
      status: 'unresolved',
    });
    expect(byType.Message).toMatchObject({ event_count: '2', title: 'Demo checkout took 12s' });

    const event = await t.db
      .selectFrom('events')
      .select('payload')
      .where('issue_id', '=', byType.PaymentDeclinedError!.id)
      .executeTakeFirstOrThrow();
    expect(event.payload).toMatchObject({
      exception: {
        type: 'PaymentDeclinedError',
        cause: { message: 'gateway timeout after 420ms' },
      },
      context: { runtime: { name: 'node' } },
    });
  });

  it('records a fatal issue when the demo process crashes, and the process still exits 1', async () => {
    const cli = join(repoRoot, 'apps', 'demo', 'src', 'cli.ts');
    const code = await new Promise<number | null>((done) => {
      const child = spawn(
        process.execPath,
        ['--conditions=source', '--import', 'tsx', cli, 'crash'],
        {
          env: { ...process.env, FARO_DSN: dsn, NODE_OPTIONS: '' },
          stdio: 'ignore',
        },
      );
      child.on('close', done);
    });
    expect(code).toBe(1);
    const list = await waitFor(issues, (l) => l.some((i) => i.level === 'fatal'));
    expect(list.find((i) => i.level === 'fatal')).toMatchObject({
      title: 'Error: demo crashed on purpose',
      event_count: '1',
    });
  }, 30_000);
});
