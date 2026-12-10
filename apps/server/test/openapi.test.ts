import { readFile } from 'node:fs/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { buildOpenApi, ROUTES } from '../src/api/openapi.js';
import { createDb } from '../src/db/index.js';
import { buildTestApp } from './helpers/api.js';

describe('OpenAPI document', () => {
  const url = 'postgres://nobody:nothing@127.0.0.1:1/none';
  const db = createDb(url, { poolMax: 1 });
  const app = buildTestApp(url, db);
  const registered: string[] = [];
  app.addHook('onRoute', (r) => {
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    for (const m of methods) {
      if (m === 'HEAD' || !r.url.startsWith('/api/v1/') || r.url === '/api/v1/openapi.json')
        continue;
      registered.push(`${m.toLowerCase()} ${r.url.slice('/api/v1'.length)}`);
    }
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('documents exactly the routes the server registers', async () => {
    await app.ready();
    const documented = ROUTES.map((r) => `${r.method} ${r.path}`);
    expect([...documented].sort()).toEqual([...new Set(registered)].sort());
  });

  it('is served at /api/v1/openapi.json and committed up to date in docs/', async () => {
    const r = await app.inject({ url: '/api/v1/openapi.json' });
    expect(r.statusCode).toBe(200);
    const doc = buildOpenApi();
    expect(r.json()).toEqual(doc);
    const committed = await readFile(
      new URL('../../../docs/openapi.json', import.meta.url),
      'utf8',
    );
    // If this fails: npm run openapi -w @faro/server
    expect(JSON.parse(committed)).toEqual(doc);
  });

  it('describes request bodies and filters from the validation schemas', () => {
    const doc = buildOpenApi() as {
      paths: Record<
        string,
        Record<string, { parameters?: { name: string }[]; requestBody?: unknown }>
      >;
    };
    const list = doc.paths['/api/v1/projects/{projectId}/issues']?.get;
    expect(list?.parameters?.map((p) => p.name)).toEqual(
      expect.arrayContaining(['projectId', 'status', 'release', 'q', 'sort', 'cursor', 'limit']),
    );
    expect(
      JSON.stringify(doc.paths['/api/v1/issues/{issueId}/status']?.post?.requestBody),
    ).toContain('inNextRelease');
  });
});
