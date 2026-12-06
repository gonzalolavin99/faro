import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as faro from '@faro/sdk-node';
import { fakeFaro } from './helpers.js';

const fixture = join(import.meta.dirname, 'fixtures', 'crash.ts');

function runChild(
  dsn: string,
  mode: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--conditions=source', '--import', 'tsx', fixture, dsn, mode],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NODE_OPTIONS: '' },
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

describe('sdk-node', () => {
  afterEach(async () => {
    await faro.close();
  });

  it('sends captured errors with key, context and in-app frames', async () => {
    const server = await fakeFaro();
    faro.init({ dsn: server.dsn, release: 'api@2', captureUnhandled: false });
    faro.setTag('region', 'cl');
    const id = faro.captureException(new Error('kaboom'));
    expect(await faro.flush(2_000)).toBe(true);
    await server.close();

    expect(server.received).toHaveLength(1);
    const { headers, events } = server.received[0]!;
    expect(headers['x-faro-key']).toBe('fpk_node');
    const e = events[0]!;
    expect(e).toMatchObject({
      eventId: id,
      platform: 'node',
      release: 'api@2',
      tags: { region: 'cl' },
      sdk: { name: 'faro.node' },
      context: { runtime: { name: 'node', version: process.versions.node } },
    });
    expect(e.exception?.stack[0]?.file).toContain('node.test.ts');
    expect(e.exception?.stack[0]?.inApp).toBe(true);
    expect(
      e.exception?.stack.some((f) => f.file?.includes('node_modules') && f.inApp === false),
    ).toBe(true);
  });

  it('gzips large batches', async () => {
    const server = await fakeFaro();
    faro.init({ dsn: server.dsn, captureUnhandled: false });
    for (let i = 0; i < 5; i++) faro.captureMessage(`message ${String(i)} ${'x'.repeat(500)}`);
    await faro.flush();
    await server.close();
    expect(server.received[0]?.headers['content-encoding']).toBe('gzip');
    expect(server.received[0]?.events).toHaveLength(5);
  });

  it('is a no-op before init and with an invalid DSN', async () => {
    expect(faro.captureMessage('x')).toBeUndefined();
    faro.init({ dsn: 'not a dsn' });
    expect(faro.captureException(new Error('x'))).toBeUndefined();
    expect(await faro.flush()).toBe(true);
  });

  it('flush resolves false when the server is unreachable', async () => {
    faro.init({ dsn: 'http://k@127.0.0.1:1/1', captureUnhandled: false });
    faro.captureMessage('lost');
    expect(await faro.flush(300)).toBe(false);
  });

  it('captures an uncaught exception, flushes and exits 1 like Node', async () => {
    const server = await fakeFaro();
    const r = await runChild(server.dsn, 'uncaught');
    await server.close();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('child crashed');
    const e = server.received.flatMap((x) => x.events)[0];
    expect(e).toMatchObject({
      level: 'fatal',
      release: 'crash@1',
      tags: { mechanism: 'uncaughtException' },
    });
    expect(e?.breadcrumbs?.[0]?.message).toBe('about to crash');
  }, 20_000);

  it('captures unhandled rejections and keeps the default crash behaviour', async () => {
    const server = await fakeFaro();
    const r = await runChild(server.dsn, 'rejection');
    await server.close();
    expect(r.code).toBe(1);
    expect(server.received.flatMap((x) => x.events)[0]).toMatchObject({
      tags: { mechanism: 'unhandledRejection' },
      exception: { message: 'child rejected' },
    });
  }, 20_000);

  it('does not exit when the app has its own uncaughtException handler', async () => {
    const server = await fakeFaro();
    const r = await runChild(server.dsn, 'handled');
    await server.close();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('app handler ran');
    expect(server.received.flatMap((x) => x.events)).toHaveLength(1);
  }, 20_000);

  it('fastifyOnError captures 5xx only', async () => {
    const server = await fakeFaro();
    faro.init({ dsn: server.dsn, captureUnhandled: false });
    const done = () => undefined;
    faro.fastifyOnError(
      { method: 'GET', routeOptions: { url: '/x' } },
      {},
      Object.assign(new Error('400'), { statusCode: 400 }),
      done,
    );
    faro.fastifyOnError({ method: 'GET', routeOptions: { url: '/x' } }, {}, new Error('500'), done);
    await faro.flush();
    await server.close();
    const events = server.received.flatMap((x) => x.events);
    expect(events.map((e) => e.exception?.message)).toEqual(['500']);
    expect(events[0]?.tags).toMatchObject({ 'http.route': '/x' });
  });
});
