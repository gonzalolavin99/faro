import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import { createQueryClient } from '../src/query';
import { RouterProvider } from '../src/router';
import { ThemeProvider } from '../src/theme';
import type { IssueListItem, Me } from '../src/types';

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (call: Call) => { status?: number; body?: unknown } | undefined;

/**
 * Fake `fetch` for the API: `routes` maps "METHOD /path" (without /api/v1 and the query) to a
 * handler. Unknown routes answer 404 in the API's error shape. Every call is recorded.
 */
export function fakeApi(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    // The client only ever passes string URLs.
    const url = new URL(input as string, 'http://localhost');
    const method = init.method ?? 'GET';
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const headers = { ...(init.headers as Record<string, string> | undefined) };
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const call = { method, path, query: url.searchParams, headers, body };
    calls.push(call);
    const handler = routes[`${method} ${path}`];
    const out = handler?.(call) ?? {
      status: 404,
      body: { error: { code: 'not_found', message: 'Not found' } },
    };
    const status = out.status ?? 200;
    return Promise.resolve(
      new Response(status === 204 ? null : JSON.stringify(out.body ?? {}), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

export const unauthenticated = {
  status: 401,
  body: { error: { code: 'unauthenticated', message: 'Log in first' } },
};

export function renderApp(ui: ReactElement, path = '/') {
  window.history.replaceState(null, '', path);
  const qc = createQueryClient();
  // Retries would slow error-path tests down to the retry delay.
  qc.setDefaultOptions({ queries: { ...qc.getDefaultOptions().queries, retry: false } });
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <ThemeProvider>
          <RouterProvider>{ui}</RouterProvider>
        </ThemeProvider>
      </QueryClientProvider>,
    ),
  };
}

export const ME: Me = {
  user: { id: '1', email: 'ada@example.com', name: 'Ada', isAdmin: false },
  projects: [
    { id: '7', slug: 'shop', name: 'Shop', role: 'owner' },
    { id: '9', slug: 'blog', name: 'Blog', role: 'member' },
  ],
};

export function issue(id: string, patch: Partial<IssueListItem> = {}): IssueListItem {
  const now = Date.now();
  return {
    id,
    projectId: '7',
    type: 'TypeError',
    title: `TypeError: boom ${id}`,
    culprit: 'src/cart.ts in addItem',
    level: 'error',
    status: 'unresolved',
    firstSeen: new Date(now - 3 * 86_400_000).toISOString(),
    lastSeen: new Date(now - 5 * 60_000).toISOString(),
    eventCount: 1234,
    firstRelease: '1.0.0',
    lastRelease: '1.2.0',
    resolvedInRelease: null,
    resolvedAt: null,
    ignoredUntil: null,
    regressedAt: null,
    assigneeId: null,
    stats24h: Array.from({ length: 24 }, (_, i) => (i % 6 === 0 ? 3 : 0)),
    ...patch,
  };
}
