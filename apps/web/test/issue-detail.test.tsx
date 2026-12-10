// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exceptionChain, frameLocation } from '../src/components/StackTrace';
import { IssueDetailPage, statusText } from '../src/pages/IssueDetailPage';
import type { EventSummary, IssueDetail, StoredEvent } from '../src/types';
import { fakeApi, issue, renderApp, type Call } from './helpers';

const E1 = '11111111-1111-4111-8111-111111111111';
const E2 = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function storedEvent(
  patch: { [K in keyof StoredEvent]?: StoredEvent[K] | undefined } = {},
): StoredEvent {
  return {
    eventId: E1,
    timestamp: '2026-12-10T10:00:00.000Z',
    platform: 'browser',
    level: 'error',
    release: 'shop@1.2.0',
    environment: 'production',
    exception: {
      type: 'TypeError',
      message: "Cannot read properties of undefined (reading 'id')",
      stack: [
        {
          file: 'src/cart.ts',
          function: 'addItem',
          line: 42,
          column: 7,
          inApp: true,
          minified: {
            file: 'https://shop.example/assets/app-3f2a.js',
            function: 'a',
            line: 1,
            column: 9001,
          },
        },
        { file: 'node_modules/react-dom/index.js', function: 'commitRoot', line: 100, column: 1 },
        { file: 'https://shop.example/assets/vendor.js', line: 1, column: 5, unresolved: true },
      ],
      rawStack: 'TypeError: Cannot read…\n    at a (app-3f2a.js:1:9001)',
      cause: { type: 'Error', message: 'lookup failed', stack: [] },
    },
    breadcrumbs: [
      { timestamp: '2026-12-10T09:59:58.100Z', category: 'navigation', message: '/cart' },
      {
        timestamp: '2026-12-10T09:59:59.250Z',
        category: 'http',
        level: 'error',
        message: 'POST /api/cart',
        data: { status: 500, retried: false },
      },
    ],
    context: { browser: { name: 'Firefox', version: '133' }, url: 'https://shop.example/cart' },
    user: { id: 'u_7' },
    tags: { region: 'cl' },
    extra: { attempt: 2 },
    sdk: { name: 'faro.browser', version: '0.1.0' },
    // `undefined` removes a field (a message event has no exception).
    ...(patch as StoredEvent),
  };
}

function detail(patch: Partial<IssueDetail> = {}): IssueDetail {
  return {
    ...issue('5'),
    fingerprint: 'abc',
    fingerprintVersion: 1,
    fingerprintInput: 'TypeError|src/cart.ts:addItem',
    mergedFingerprints: 0,
    latestEvent: storedEvent(),
    ...patch,
  };
}

const summary = (id: string, patch: Partial<EventSummary> = {}): EventSummary => ({
  eventId: id,
  receivedAt: new Date(Date.now() - 60_000).toISOString(),
  occurredAt: new Date(Date.now() - 60_000).toISOString(),
  release: 'shop@1.2.0',
  environment: 'production',
  level: 'error',
  message: `message of ${id}`,
  userId: 'u_7',
  ...patch,
});

function setup(
  d: IssueDetail = detail(),
  routes: Record<string, (c: Call) => { status?: number; body?: unknown }> = {},
) {
  let current = d;
  return fakeApi({
    'GET /issues/5': () => ({ body: current }),
    'GET /issues/5/events': (c) =>
      c.query.get('cursor') === 'P2'
        ? { body: { events: [summary(E2, { message: 'older one' })], nextCursor: null } }
        : { body: { events: [summary(E1)], nextCursor: 'P2' } },
    [`GET /issues/5/events/${E2}`]: () => ({
      body: {
        receivedAt: '2026-12-09T08:00:00.000Z',
        event: storedEvent({ eventId: E2, message: 'second', exception: undefined }),
      },
    }),
    'GET /issues/5/counts': (c) => ({
      body: {
        interval: c.query.get('range') === '30d' ? 'day' : 'hour',
        points: [
          { time: '2026-12-10T09:00:00Z', count: 4 },
          { time: '2026-12-10T10:00:00Z', count: 6 },
        ],
      },
    }),
    'GET /issues/5/tags': () => ({
      body: {
        tags: [
          {
            key: 'browser',
            total: 10,
            values: [
              { value: 'Firefox', count: 7, lastSeen: '2026-12-10T10:00:00Z' },
              { value: 'Chrome', count: 3, lastSeen: '2026-12-10T10:00:00Z' },
            ],
          },
        ],
      },
    }),
    'POST /issues/5/status': (c) => {
      const b = c.body as {
        status: IssueDetail['status'];
        inNextRelease?: boolean;
        untilEvents?: number;
      };
      current = {
        ...current,
        status: b.status,
        resolvedInRelease: b.inNextRelease ? 'shop@1.2.0' : null,
        ignoredUntil: b.untilEvents
          ? { untilEventCount: current.eventCount + b.untilEvents }
          : null,
      };
      return { body: current };
    },
    ...routes,
  });
}

const PATH = '/issues/5';

describe('issue detail', () => {
  it('shows title, culprit, status, counts and releases', async () => {
    setup(detail({ firstRelease: 'shop@1.0.0', lastRelease: 'shop@1.2.0', eventCount: 1500 }));
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'TypeError: boom 5' }),
    ).toBeTruthy();
    expect(screen.getByText('src/cart.ts in addItem')).toBeTruthy();
    expect(screen.getByText('Unresolved')).toBeTruthy();
    expect(screen.getByText('1,500')).toBeTruthy();
    expect(screen.getByText('in shop@1.0.0')).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Issues' }).getAttribute('href')).toBe(
      '/projects/7/issues',
    );
  });

  it('renders the stack: in-app first, library frames collapsed, cause chain, unresolved flag', async () => {
    setup();
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    const stack = await screen.findByRole('region', { name: 'Stack trace' });
    const frames = () => within(stack).getAllByRole('listitem');
    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.textContent).toContain('addItem');
    expect(frames()[0]!.textContent).toContain('src/cart.ts:42:7');
    expect(within(stack).getByText(/Caused by/).parentElement?.textContent).toBe(
      'Caused by Error: lookup failed',
    );

    fireEvent.click(within(stack).getByLabelText('Show 2 library frames'));
    expect(frames()).toHaveLength(3);
    expect(frames()[2]!.textContent).toContain('unresolved');
    expect(frames()[2]!.textContent).toContain('<anonymous>');
  });

  it('toggles original / minified / raw views', async () => {
    setup();
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    const stack = await screen.findByRole('region', { name: 'Stack trace' });
    const original = within(stack).getByRole('button', { name: 'Original' });
    expect(original.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(stack).getByRole('button', { name: 'Minified' }));
    expect(within(stack).getAllByRole('listitem')[0]!.textContent).toContain(
      'https://shop.example/assets/app-3f2a.js:1:9001',
    );
    fireEvent.click(within(stack).getByRole('button', { name: 'Raw' }));
    expect(stack.querySelector('pre')?.textContent).toContain('at a (app-3f2a.js:1:9001)');
  });

  it('offers no minified toggle when no source map applied, and shows the raw stack when frames are empty', async () => {
    setup(
      detail({
        latestEvent: storedEvent({
          exception: { type: 'Error', message: 'x', stack: [], rawStack: 'Error: x\n  at foo' },
        }),
      }),
    );
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    const stack = await screen.findByRole('region', { name: 'Stack trace' });
    expect(within(stack).queryByRole('button', { name: 'Minified' })).toBeNull();
    expect(stack.querySelector('pre')?.textContent).toBe('Error: x\n  at foo');
  });

  it('shows breadcrumbs, context, tags and why the events are grouped', async () => {
    setup();
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    const crumbs = await screen.findByRole('region', { name: 'Breadcrumbs' });
    const items = within(crumbs).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[1]!.textContent).toContain('POST /api/cart');
    expect(items[1]!.textContent).toContain('status=500');
    expect(items[1]!.textContent).toContain('retried=false');

    const ctx = screen.getByRole('region', { name: 'Context' });
    expect(within(ctx).getByText('Firefox 133')).toBeTruthy();
    expect(within(ctx).getByText('u_7')).toBeTruthy();
    expect(within(ctx).getByText('https://shop.example/cart').tagName).toBe('DD'); // text, not a link
    expect(within(ctx).queryByRole('link')).toBeNull();

    const tags = await screen.findByRole('region', { name: 'Tags' });
    expect(within(tags).getByText('70%')).toBeTruthy();
    expect(within(tags).getByText('30%')).toBeTruthy();
    expect(screen.getByText('TypeError|src/cart.ts:addItem')).toBeTruthy();
  });

  it('lists events, pages through them and opens one via the URL', async () => {
    const { calls } = setup();
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    const events = await screen.findByRole('region', { name: 'Events' });
    await within(events).findByText(`message of ${E1}`);
    expect(
      within(events).getByText(`message of ${E1}`).closest('tr')?.getAttribute('aria-current'),
    ).toBe('true');
    fireEvent.click(within(events).getByRole('button', { name: 'Load more events' }));
    const older = await within(events).findByRole('link', { name: `Event ${E2}` });
    fireEvent.click(older);
    expect(window.location.search).toBe(`?event=${E2}`);
    expect(await screen.findByRole('heading', { name: /Selected event/ })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Message' }).textContent).toBe('second');
    expect(calls.some((c) => c.path === `/issues/5/events/${E2}`)).toBe(true);

    fireEvent.click(screen.getByRole('link', { name: 'show latest' }));
    expect(window.location.search).toBe('');
    expect(await screen.findByRole('region', { name: 'Stack trace' })).toBeTruthy();
  });

  it('ignores a malformed event id in the URL and reports a missing event', async () => {
    setup(detail(), {
      [`GET /issues/5/events/${E1}`]: () => ({
        status: 404,
        body: { error: { code: 'not_found', message: 'Event not found' } },
      }),
    });
    renderApp(<IssueDetailPage issueId="5" />, `${PATH}?event=../../admin`);
    expect(await screen.findByRole('heading', { name: 'Latest event' })).toBeTruthy();
    cleanup();
    renderApp(<IssueDetailPage issueId="5" />, `${PATH}?event=${E1}`);
    expect((await screen.findByRole('alert')).textContent).toContain('Event not found');
  });

  it('switches the trend range through the URL', async () => {
    const { calls } = setup();
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    expect(
      await screen.findByRole('img', { name: '10 events in the last 24h, per hour' }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: '30d' }));
    expect(window.location.search).toBe('?range=30d');
    expect(
      await screen.findByRole('img', { name: '10 events in the last 30d, per day' }),
    ).toBeTruthy();
    expect(
      calls.filter((c) => c.path === '/issues/5/counts').map((c) => c.query.get('range')),
    ).toEqual(['24h', '30d']);
  });

  it('answers "not found" for issues of other projects', async () => {
    fakeApi({
      'GET /issues/5': () => ({
        status: 404,
        body: { error: { code: 'not_found', message: 'Issue not found' } },
      }),
    });
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    expect(await screen.findByRole('heading', { name: 'Issue not found' })).toBeTruthy();
  });

  it('copes with an issue without stored events (expired)', async () => {
    setup(detail({ latestEvent: null }), {
      'GET /issues/5/events': () => ({ body: { events: [], nextCursor: null } }),
    });
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    expect(
      await screen.findByText('No events stored for this issue (they may have expired).'),
    ).toBeTruthy();
  });
});

describe('triage', () => {
  it('resolves, then reopens, invalidating the project lists', async () => {
    const { calls } = setup();
    const { qc } = renderApp(<IssueDetailPage issueId="5" />, PATH);
    qc.setQueryData(['issues-summary', '7'], { unresolved: 1, resolved: 0, ignored: 0 });
    fireEvent.click(await screen.findByRole('button', { name: 'Resolve' }));
    expect(await screen.findByText('Resolved')).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ status: 'resolved' });
    expect(calls.find((c) => c.method === 'POST')?.headers['x-faro-csrf']).toBe('1');
    expect(qc.getQueryState(['issues-summary', '7'])?.isInvalidated).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(await screen.findByText('Unresolved')).toBeTruthy();
    expect(calls.filter((c) => c.method === 'POST').at(-1)?.body).toEqual({ status: 'unresolved' });
  });

  it('resolves in the next release', async () => {
    setup();
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    fireEvent.click(await screen.findByRole('button', { name: 'Resolve in next release' }));
    expect(await screen.findByText('Resolved in the release after shop@1.2.0')).toBeTruthy();
  });

  it('shows the API error when the project has no release yet', async () => {
    setup(detail(), {
      'POST /issues/5/status': () => ({
        status: 400,
        body: { error: { code: 'no_release', message: 'This project has no release yet' } },
      }),
    });
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    fireEvent.click(await screen.findByRole('button', { name: 'Resolve in next release' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'This project has no release yet',
    );
    expect(screen.getByText('Unresolved')).toBeTruthy();
  });

  it('ignores until N more events or for a time', async () => {
    const { calls } = setup(detail({ eventCount: 40 }));
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    fireEvent.click(await screen.findByText('Ignore…'));
    fireEvent.click(screen.getByRole('button', { name: 'Until 10 more events' }));
    expect(await screen.findByText('Ignored until 50 events')).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      status: 'ignored',
      untilEvents: 10,
    });
  });

  it('sends the ignore date computed when clicked', async () => {
    const { calls } = setup();
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    fireEvent.click(await screen.findByText('Ignore…'));
    const clickedAt = Date.now();
    fireEvent.click(screen.getByRole('button', { name: 'For 24 hours' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST')).toBe(true);
    });
    const body = calls.find((c) => c.method === 'POST')?.body as {
      status: string;
      untilDate: string;
    };
    expect(body.status).toBe('ignored');
    const delta = Date.parse(body.untilDate) - clickedAt - 86_400_000;
    expect(Math.abs(delta)).toBeLessThan(5_000);
  });

  it('describes every status', () => {
    const base = detail();
    expect(statusText({ ...base, status: 'ignored', ignoredUntil: null })).toBe('Ignored forever');
    expect(
      statusText({
        ...base,
        status: 'ignored',
        ignoredUntil: { untilEventCount: 1240, untilDate: '2026-12-12T00:00:00Z' },
      }),
    ).toMatch(/^Ignored until 1,240 events or Dec 12, 2026/);
    expect(statusText({ ...base, regressedAt: '2026-12-01T00:00:00Z' })).toBe(
      'Unresolved (regressed)',
    );
  });
});

describe('hostile event data (XSS)', () => {
  const X = '<img src=x onerror="window.__pwned=1">';
  const S = '<script>window.__pwned=1</script>';

  it('renders payloads in every field as text: no elements, no links, nothing runs', async () => {
    const hostile = storedEvent({
      release: X,
      environment: S,
      exception: {
        type: X,
        message: S,
        stack: [{ file: `javascript:alert(1)//${X}`, function: S, line: 1, inApp: true }],
        rawStack: X,
        cause: { type: S, message: X, stack: [] },
      },
      breadcrumbs: [{ timestamp: X, category: 'custom', message: S, data: { [X]: S } }],
      context: {
        url: 'javascript:alert(document.cookie)',
        route: X,
        browser: { name: S },
        os: { name: X },
      },
      user: { id: S },
      tags: { [X]: S },
      extra: { [S]: X },
      sdk: { name: X, version: S },
    });
    setup(detail({ title: X, culprit: S, fingerprintInput: X, latestEvent: hostile }), {
      'GET /issues/5/events': () => ({
        body: { events: [summary(E1, { message: X, userId: S, release: S })], nextCursor: null },
      }),
      'GET /issues/5/tags': () => ({
        body: {
          tags: [
            {
              key: X,
              total: 1,
              values: [{ value: S, count: 1, lastSeen: '2026-12-10T10:00:00Z' }],
            },
          ],
        },
      }),
    });
    renderApp(<IssueDetailPage issueId="5" />, PATH);
    await screen.findByRole('region', { name: 'Tags' });
    await screen.findByText(X, { selector: 'td' });

    const main = document.body;
    expect(main.querySelectorAll('img, script, iframe, object, embed')).toHaveLength(0);
    for (const a of main.querySelectorAll('a')) {
      expect(a.getAttribute('href') ?? '').not.toMatch(/^\s*javascript:/i);
    }
    for (const el of main.querySelectorAll('*')) {
      for (const attr of el.getAttributeNames()) expect(attr.startsWith('on'), attr).toBe(false);
    }
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
    // The text is there, verbatim.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(X);
    expect(screen.getByText('javascript:alert(document.cookie)').tagName).toBe('DD');
    expect(main.textContent).toContain(S);
  });
});

describe('stack helpers', () => {
  it('formats locations', () => {
    expect(frameLocation({ file: 'a.js', line: 1, column: 2 })).toBe('a.js:1:2');
    expect(frameLocation({ file: 'a.js', line: 1 })).toBe('a.js:1');
    expect(frameLocation({ module: 'node:fs' })).toBe('node:fs');
    expect(frameLocation({})).toBe('<unknown>');
  });

  it('bounds the cause chain (a cyclic or absurdly deep payload cannot hang the page)', () => {
    const e: { type: string; cause?: unknown } = { type: 'Error' };
    e.cause = e;
    expect(exceptionChain(e as never)).toHaveLength(20);
    expect(exceptionChain(undefined)).toEqual([]);
  });
});
