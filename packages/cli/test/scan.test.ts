import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { artifactName, FaroClient, scan } from '@faro/cli';

const MAP = JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' });

describe('artifactName', () => {
  it('joins the URL prefix and the relative path with forward slashes', () => {
    expect(artifactName('~/', 'app.js')).toBe('~/app.js');
    expect(artifactName('~/assets/', 'chunks/a.js')).toBe('~/assets/chunks/a.js');
    expect(artifactName('https://cdn.example/v2', 'app.js')).toBe('https://cdn.example/v2/app.js');
  });
});

describe('scan', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'faro-cli-'));
    await mkdir(join(dir, 'chunks'));
    await mkdir(join(dir, 'maps'));
    await writeFile(join(dir, 'app.js'), 'x()\n//# sourceMappingURL=app.js.map\n');
    await writeFile(join(dir, 'app.js.map'), MAP);
    // Map named freely and in another folder: paired through the comment, not the name.
    await writeFile(join(dir, 'chunks/a.mjs'), 'y()\n/*# sourceMappingURL=../maps/chunk-a.map */');
    await writeFile(join(dir, 'maps/chunk-a.map'), MAP);
    await writeFile(
      join(dir, 'inline.js'),
      `z()\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(MAP).toString('base64')}\n`,
    );
    await writeFile(join(dir, 'plain.js'), 'no map here');
    await writeFile(join(dir, 'broken.js'), 'w()\n//# sourceMappingURL=gone.js.map');
    await writeFile(join(dir, 'stale.js.map'), MAP);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('pairs files through sourceMappingURL and reports every mismatch', async () => {
    const r = await scan(dir, '~/static');
    expect(r.artifacts.map((a) => [a.name, a.mapPath?.slice(dir.length)])).toEqual([
      ['~/static/app.js', '/app.js.map'],
      ['~/static/chunks/a.mjs', '/maps/chunk-a.map'],
      ['~/static/inline.js', undefined],
    ]);
    expect(r.artifacts.every((a) => a.map.toString() === MAP)).toBe(true);
    expect(r.withoutMap.map((p) => p.slice(dir.length))).toEqual(['/plain.js']);
    expect(r.missingMap.map((m) => m.jsPath.slice(dir.length))).toEqual(['/broken.js']);
    expect(r.orphanMaps.map((p) => p.slice(dir.length))).toEqual(['/stale.js.map']);
  });
});

describe('FaroClient', () => {
  const ok = () => new Response(JSON.stringify({ created: true }), { status: 201 });

  it('retries 5xx, 429 (honouring Retry-After) and network errors', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(ok());
    const c = new FaroClient({
      url: 'https://faro.example/',
      projectId: '7',
      token: 'fat_x',
      fetch: f,
      backoffMs: 1,
    });
    await expect(c.createRelease('web@1')).resolves.toEqual({ created: true });
    expect(f).toHaveBeenCalledTimes(4);
    const [url, init] = f.mock.calls[0] ?? [];
    expect(url).toBe('https://faro.example/api/v1/projects/7/releases');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer fat_x');
  });

  it('does not retry client errors and surfaces the server error code', async () => {
    const f = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'insufficient_scope', message: 'no' } }), {
        status: 403,
      }),
    );
    const c = new FaroClient({
      url: 'https://faro.example',
      projectId: '7',
      token: 'fat_x',
      fetch: f,
      backoffMs: 1,
    });
    await expect(c.createRelease('v')).rejects.toMatchObject({
      status: 403,
      code: 'insufficient_scope',
    });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('gives up after the retries with a network error', async () => {
    const f = vi.fn<typeof fetch>().mockRejectedValue(new Error('ENOTFOUND'));
    const c = new FaroClient({
      url: 'https://nowhere',
      projectId: '7',
      token: 'fat_x',
      fetch: f,
      retries: 2,
      backoffMs: 1,
    });
    await expect(c.createRelease('v')).rejects.toMatchObject({ status: 0, code: 'network' });
    expect(f).toHaveBeenCalledTimes(3);
  });
});
