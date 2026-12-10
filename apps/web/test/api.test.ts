// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, issuesQueryString, request } from '../src/api';
import { fakeApi } from './helpers';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api client', () => {
  it('sends the CSRF header on mutating requests only, same-origin credentials always', async () => {
    const { calls, fetchMock } = fakeApi({
      'GET /auth/me': () => ({ body: { user: {}, projects: [] } }),
      'POST /auth/login': () => ({ body: { user: {} } }),
    });
    await api.me();
    await api.login({ email: 'a@b.c', password: 'x' });
    expect(calls[0]?.headers['x-faro-csrf']).toBeUndefined();
    expect(calls[1]?.headers['x-faro-csrf']).toBe('1');
    expect(calls[1]?.headers['content-type']).toBe('application/json');
    expect(calls[1]?.body).toEqual({ email: 'a@b.c', password: 'x' });
    for (const c of fetchMock.mock.calls) expect(c[1]?.credentials).toBe('same-origin');
  });

  it('turns the API error shape into an ApiError', async () => {
    fakeApi({
      'POST /auth/login': () => ({
        status: 429,
        body: { error: { code: 'rate_limited', message: 'Too many login attempts' } },
      }),
    });
    const err = await api.login({ email: 'a@b.c', password: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 429,
      code: 'rate_limited',
      message: 'Too many login attempts',
    });
  });

  it('copes with non-JSON error bodies (a proxy error page)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('<html>Bad gateway</html>', { status: 502 }))),
    );
    await expect(request('GET', '/auth/me')).rejects.toMatchObject({
      status: 502,
      code: 'http_error',
      message: 'Request failed (502)',
    });
  });

  it('reports network failures as status 0 and keeps aborts as aborts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
    );
    await expect(request('GET', '/auth/me')).rejects.toMatchObject({ status: 0, code: 'network' });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new DOMException('aborted', 'AbortError'))),
    );
    await expect(request('GET', '/auth/me')).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('answers undefined for 204', async () => {
    fakeApi({ 'POST /auth/logout': () => ({ status: 204 }) });
    await expect(api.logout()).resolves.toBeUndefined();
  });

  it('encodes ids and filters', async () => {
    const { calls } = fakeApi({});
    await api
      .issues('7/../1', { status: 'all', sort: 'events', q: 'a&b=c', level: 'fatal' }, 'CUR')
      .catch(() => undefined);
    expect(calls[0]?.path).toBe('/projects/7%2F..%2F1/issues');
    expect(Object.fromEntries(calls[0]!.query)).toEqual({
      status: 'all',
      sort: 'events',
      q: 'a&b=c',
      level: 'fatal',
      cursor: 'CUR',
    });
    expect(issuesQueryString({ status: 'unresolved', sort: 'last_seen' })).toBe(
      'status=unresolved&sort=last_seen',
    );
  });
});
