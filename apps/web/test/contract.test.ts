import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Issue, IssueListItem } from '../src/types';
import { issue } from './helpers';

// The dashboard's hand-written response types must match the API's OpenAPI document
// (generated from the server's Zod schemas). A renamed or new field fails here.
const doc = JSON.parse(
  readFileSync(new URL('../../../docs/openapi.json', import.meta.url), 'utf8'),
) as {
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
};

interface Schema {
  properties?: Record<string, unknown>;
  required?: string[];
  items?: Schema;
}

function responseSchema(path: string): Schema {
  const op = doc.paths[path]?.get;
  const ok = op?.responses['200'] as { content?: Record<string, { schema: Schema }> } | undefined;
  const schema = ok?.content?.['application/json']?.schema;
  if (!schema) throw new Error(`no 200 JSON schema for GET ${path}`);
  return schema;
}

describe('API contract', () => {
  it('issue list items have exactly the fields of IssueListItem', () => {
    const list = responseSchema('/api/v1/projects/{projectId}/issues');
    const item = (list.properties?.issues as Schema).items!;
    const sample: IssueListItem = issue('1');
    expect(Object.keys(item.properties ?? {}).sort()).toEqual(Object.keys(sample).sort());
    expect([...(item.required ?? [])].sort()).toEqual(Object.keys(sample).sort());
    expect(Object.keys(list.properties ?? {}).sort()).toEqual(['issues', 'nextCursor']);
  });

  it('issue detail contains every Issue field', () => {
    const detail = responseSchema('/api/v1/issues/{issueId}');
    const sample: Issue = issue('1');
    for (const k of Object.keys(sample)) {
      if (k !== 'stats24h') expect(detail.required, k).toContain(k);
    }
  });

  it('the summary has one count per status', () => {
    const s = responseSchema('/api/v1/projects/{projectId}/issues/summary');
    expect(Object.keys(s.properties ?? {}).sort()).toEqual(['ignored', 'resolved', 'unresolved']);
  });
});
