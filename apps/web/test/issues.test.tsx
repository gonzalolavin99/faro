// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IssueFilters } from '../src/api';
import { formatRelative } from '../src/components/RelativeTime';
import {
  dsnToShow,
  filtersFromSearch,
  IssuesPage,
  searchFromFilters,
} from '../src/pages/IssuesPage';
import type { IssueListItem, PublicKey } from '../src/types';
import { fakeApi, issue, ME, renderApp, type Call } from './helpers';

const project = ME.projects[0]!;
const PATH = '/projects/7/issues';

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(
  list: (c: Call) => { issues: IssueListItem[]; nextCursor: string | null } = () => ({
    issues: [issue('1'), issue('2')],
    nextCursor: null,
  }),
  counts = { unresolved: 2, resolved: 5, ignored: 1 },
) {
  return fakeApi({
    'GET /projects/7/issues': (c) => ({ body: list(c) }),
    'GET /projects/7/issues/summary': () => ({ body: counts }),
    'GET /projects/7/keys': () => ({
      body: {
        keys: [
          {
            id: '1',
            publicKey: 'old',
            label: null,
            createdAt: '',
            revokedAt: '2026-01-01',
            dsn: null,
          },
          {
            id: '2',
            publicKey: 'fpk_x',
            label: null,
            createdAt: '',
            revokedAt: null,
            dsn: 'https://fpk_x@faro.test/7',
          },
        ],
      },
    }),
  });
}

const listCalls = (calls: Call[]) => calls.filter((c) => c.path === '/projects/7/issues');
const url = () => window.location.pathname + window.location.search;

describe('issues list', () => {
  it('shows each issue with level, culprit, events, sparkline and relative times', async () => {
    setup(() => ({
      issues: [
        issue('1', { level: 'fatal', regressedAt: '2026-12-01T00:00:00Z', eventCount: 1234567 }),
      ],
      nextCursor: null,
    }));
    renderApp(<IssuesPage project={project} />, PATH);
    const link = await screen.findByRole('link', { name: 'TypeError: boom 1' });
    expect(link.getAttribute('href')).toBe('/issues/1');
    const row = link.closest('tr')!;
    const cells = within(row);
    expect(cells.getByText('fatal')).toBeTruthy();
    expect(cells.getByText('regressed')).toBeTruthy();
    expect(cells.getByText('src/cart.ts in addItem')).toBeTruthy();
    expect(cells.getByText('1,234,567')).toBeTruthy();
    // 4 hours with 3 events each in the fixture.
    expect(cells.getByRole('img', { name: '12 events in the last 24 hours' })).toBeTruthy();
    const times = row.querySelectorAll('time');
    expect(times[0]?.textContent).toBe('5 minutes ago');
    expect(times[0]?.getAttribute('title')).toMatch(/\d{4}/); // absolute time on hover
    expect(times[1]?.textContent).toBe('3 days ago');
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Issue',
      'Last 24 hours',
      'Events',
      'Last seen',
      'First seen',
    ]);
  });

  it('renders hostile event text as text, never as markup', async () => {
    const xss = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';
    setup(() => ({
      issues: [issue('1', { title: xss, culprit: `javascript:alert(1) ${xss}` })],
      nextCursor: null,
    }));
    renderApp(<IssuesPage project={project} />, PATH);
    const link = await screen.findByRole('link', { name: xss });
    expect(link.textContent).toBe(xss);
    expect(link.getAttribute('href')).toBe('/issues/1');
    expect(document.querySelector('table img, table script')).toBeNull();
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('shows tab counts, marks the current tab and switches status through the URL', async () => {
    const { calls } = setup();
    renderApp(<IssuesPage project={project} />, PATH);
    const nav = await screen.findByRole('navigation', { name: 'Issue status' });
    await waitFor(() => {
      expect(within(nav).getByRole('link', { name: /Resolved/ }).textContent).toBe('Resolved5');
    });
    expect(within(nav).getByRole('link', { name: /All/ }).textContent).toBe('All8');
    expect(
      within(nav)
        .getByRole('link', { name: /Unresolved/ })
        .getAttribute('aria-current'),
    ).toBe('page');

    fireEvent.click(within(nav).getByRole('link', { name: /Ignored/ }));
    expect(url()).toBe('/projects/7/issues?status=ignored');
    await waitFor(() => {
      expect(listCalls(calls).at(-1)?.query.get('status')).toBe('ignored');
    });
    expect(
      within(nav)
        .getByRole('link', { name: /Ignored/ })
        .getAttribute('aria-current'),
    ).toBe('page');
  });

  it('searches on submit, keeps filters in the URL and restores them from a shared link', async () => {
    const { calls } = setup();
    renderApp(<IssuesPage project={project} />, `${PATH}?status=all&sort=events&level=fatal`);
    await screen.findByRole('link', { name: 'TypeError: boom 1' });
    expect(screen.getByLabelText<HTMLSelectElement>('Sort by').value).toBe('events');
    expect(screen.getByLabelText<HTMLSelectElement>('Level').value).toBe('fatal');

    fireEvent.change(screen.getByLabelText('Search issues'), { target: { value: '  cart  ' } });
    expect(listCalls(calls).every((c) => !c.query.has('q'))).toBe(true); // not on every keystroke
    fireEvent.submit(screen.getByRole('search'));
    expect(url()).toBe('/projects/7/issues?status=all&sort=events&q=cart&level=fatal');
    await waitFor(() => {
      expect(Object.fromEntries(listCalls(calls).at(-1)!.query)).toEqual({
        status: 'all',
        sort: 'events',
        q: 'cart',
        level: 'fatal',
      });
    });

    fireEvent.change(screen.getByLabelText('Level'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'last_seen' } });
    expect(url()).toBe('/projects/7/issues?status=all&q=cart');
  });

  it('loads more pages with the cursor', async () => {
    const { calls } = setup((c) =>
      c.query.get('cursor') === 'NEXT'
        ? { issues: [issue('3')], nextCursor: null }
        : { issues: [issue('1'), issue('2')], nextCursor: 'NEXT' },
    );
    renderApp(<IssuesPage project={project} />, PATH);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('link', { name: 'TypeError: boom 3' })).toBeTruthy();
    expect(screen.getAllByRole('row')).toHaveLength(4); // header + 3
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(listCalls(calls).map((c) => c.query.get('cursor'))).toEqual([null, 'NEXT']);
  });

  it('keeps loaded issues when the next page fails, and can retry it', async () => {
    let fail = true;
    fakeApi({
      'GET /projects/7/issues': (c) => {
        if (c.query.get('cursor') !== 'NEXT')
          return { body: { issues: [issue('1')], nextCursor: 'NEXT' } };
        if (fail)
          return {
            status: 500,
            body: { error: { code: 'internal', message: 'Internal server error' } },
          };
        return { body: { issues: [issue('2')], nextCursor: null } };
      },
      'GET /projects/7/issues/summary': () => ({
        body: { unresolved: 2, resolved: 0, ignored: 0 },
      }),
    });
    renderApp(<IssuesPage project={project} />, PATH);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Internal server error');
    expect(screen.getByRole('link', { name: 'TypeError: boom 1' })).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'TypeError: boom 2' })).toBeTruthy();
  });

  it('shows the API error with a retry button when the list fails', async () => {
    fakeApi({
      'GET /projects/7/issues': () => ({
        status: 400,
        body: { error: { code: 'invalid_cursor', message: 'Invalid cursor' } },
      }),
      'GET /projects/7/issues/summary': () => ({
        body: { unresolved: 0, resolved: 0, ignored: 0 },
      }),
    });
    renderApp(<IssuesPage project={project} />, PATH);
    expect((await screen.findByRole('alert')).textContent).toContain('Invalid cursor');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('first-run empty state: shows the DSN of an active key to install the SDK', async () => {
    setup(() => ({ issues: [], nextCursor: null }), { unresolved: 0, resolved: 0, ignored: 0 });
    renderApp(<IssuesPage project={project} />, PATH);
    expect(await screen.findByRole('heading', { name: 'No events yet' })).toBeTruthy();
    await waitFor(() => {
      expect(document.querySelector('pre code')?.textContent).toContain(
        "dsn: 'https://fpk_x@faro.test/7'",
      );
    });
  });

  it('filtered empty state offers to clear the filters; release/environment chips are removable', async () => {
    setup((c) =>
      c.query.has('q')
        ? { issues: [], nextCursor: null }
        : { issues: [issue('1')], nextCursor: null },
    );
    renderApp(<IssuesPage project={project} />, `${PATH}?q=nothing&release=1.2.0&environment=prod`);
    expect(await screen.findByRole('heading', { name: 'No unresolved issues' })).toBeTruthy();
    const chips = screen.getByRole('list', { name: 'Active filters' });
    fireEvent.click(within(chips).getByRole('button', { name: 'Remove release filter 1.2.0' }));
    expect(url()).toBe('/projects/7/issues?q=nothing&environment=prod');
    fireEvent.click(await screen.findByRole('button', { name: 'Clear filters' }));
    expect(url()).toBe('/projects/7/issues');
    expect(await screen.findByRole('link', { name: 'TypeError: boom 1' })).toBeTruthy();
  });

  it('caught-up empty state when a project has issues but none unresolved', async () => {
    setup(() => ({ issues: [], nextCursor: null }), { unresolved: 0, resolved: 3, ignored: 0 });
    renderApp(<IssuesPage project={project} />, PATH);
    expect(await screen.findByText('All caught up. New errors will show up here.')).toBeTruthy();
  });
});

describe('DSN in the empty state', () => {
  const key = (patch: Partial<PublicKey>): PublicKey => ({
    id: '1',
    publicKey: 'fpk_a',
    label: null,
    createdAt: '2026-01-01T00:00:00Z',
    revokedAt: null,
    dsn: 'https://fpk_a@faro.example/7',
    ...patch,
  });
  it('uses the API DSN of the first active key', () => {
    expect(
      dsnToShow(
        [
          key({ revokedAt: '2026-02-01', dsn: null }),
          key({ publicKey: 'fpk_b', dsn: 'https://fpk_b@x/7' }),
        ],
        '7',
        'http://localhost:3000',
      ),
    ).toEqual({ dsn: 'https://fpk_b@x/7', guessed: false });
  });
  it('guesses from the dashboard origin when the server has no public URL', () => {
    expect(dsnToShow([key({ dsn: null })], '7', 'http://localhost:3000')).toEqual({
      dsn: 'http://fpk_a@localhost:3000/7',
      guessed: true,
    });
  });
  it('shows nothing without an active key', () => {
    expect(dsnToShow([key({ revokedAt: '2026-02-01', dsn: null })], '7', 'http://h')).toBeNull();
    expect(dsnToShow([], '7', 'http://h')).toBeNull();
  });
});

describe('filters in the URL', () => {
  it('ignores unknown or invalid values and trims long input', () => {
    const f = filtersFromSearch(
      new URLSearchParams({
        status: 'deleted',
        sort: 'random',
        level: 'debug',
        q: '  ' + 'x'.repeat(300),
      }),
    );
    expect(f.status).toBe('unresolved');
    expect(f.sort).toBe('last_seen');
    expect(f.level).toBeUndefined();
    expect(f.q).toHaveLength(200);
  });

  it('round-trips and leaves defaults out', () => {
    const f: IssueFilters = {
      status: 'resolved',
      sort: 'events',
      q: 'a b&c',
      level: 'info',
      release: 'v1+2',
      environment: 'prod',
    };
    expect(filtersFromSearch(new URLSearchParams(searchFromFilters(f)))).toEqual(f);
    expect(searchFromFilters({ status: 'unresolved', sort: 'last_seen' })).toBe('');
  });
});

describe('relative time', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  it.each([
    ['2026-12-10T11:59:30Z', 'just now'],
    ['2026-12-10T11:58:00Z', '2 minutes ago'],
    ['2026-12-10T09:00:00Z', '3 hours ago'],
    ['2026-12-09T12:00:00Z', 'yesterday'],
    ['2026-11-26T12:00:00Z', '2 weeks ago'],
    ['2025-12-10T12:00:00Z', 'last year'],
    ['2026-12-10T12:05:00Z', 'in 5 minutes'],
    ['not a date', 'not a date'],
  ])('%s → %s', (iso, expected) => {
    expect(formatRelative(iso, now)).toBe(expected);
  });
});

describe('switching projects', () => {
  it('never shows the previous project issues while the next one loads', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    fakeApi({
      'GET /projects/7/issues': () => ({ body: { issues: [issue('1')], nextCursor: null } }),
      'GET /projects/7/issues/summary': () => ({
        body: { unresolved: 1, resolved: 0, ignored: 0 },
      }),
      'GET /projects/9/issues/summary': () => ({
        body: { unresolved: 1, resolved: 0, ignored: 0 },
      }),
    });
    const fetchFor7 = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((input as string).startsWith('/api/v1/projects/9/issues?')) {
        await gate;
        return new Response(
          JSON.stringify({ issues: [issue('9', { projectId: '9' })], nextCursor: null }),
        );
      }
      return fetchFor7(input, init);
    });
    function Switcher() {
      const [p, setP] = useState(project);
      return (
        <>
          <button
            type="button"
            onClick={() => {
              setP(ME.projects[1]!);
            }}
          >
            switch
          </button>
          <IssuesPage project={p} />
        </>
      );
    }
    renderApp(<Switcher />, PATH);
    await screen.findByRole('link', { name: 'TypeError: boom 1' });
    fireEvent.click(screen.getByRole('button', { name: 'switch' }));
    expect(await screen.findByRole('status')).toBeTruthy(); // loading, not project 7's rows
    expect(screen.queryByRole('link', { name: 'TypeError: boom 1' })).toBeNull();
    release();
    expect(await screen.findByRole('link', { name: 'TypeError: boom 9' })).toBeTruthy();
  });
});
