import type {
  Counts,
  CountsRange,
  EventList,
  Issue,
  IssueDetail,
  IssueList,
  IssueStatus,
  IssueSummary,
  Level,
  Me,
  PublicKey,
  StatusChange,
  StoredEvent,
  TagDistribution,
  User,
} from './types';

export const API_BASE = '/api/v1';

/** An error answered by the API (`{ error: { code, message } }`) or a network failure (status 0). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const isUnauthenticated = (err: unknown): boolean =>
  err instanceof ApiError && err.status === 401;

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/**
 * Same-origin JSON request. Mutating requests carry the `x-faro-csrf` header the API requires;
 * the session travels in the HttpOnly cookie, never in JavaScript.
 */
export async function request<T>(
  method: Method,
  path: string,
  body?: unknown,
  init: { signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (method !== 'GET') headers['x-faro-csrf'] = '1';
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(API_BASE + path, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'network', 'Cannot reach the faro server. Check your connection.');
  }
  if (res.status === 204) return undefined as T;
  const data: unknown = await res.json().catch(() => undefined);
  if (!res.ok) {
    const e = (data as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    throw new ApiError(
      res.status,
      typeof e?.code === 'string' ? e.code : 'http_error',
      typeof e?.message === 'string' ? e.message : `Request failed (${String(res.status)})`,
    );
  }
  return data as T;
}

const enc = encodeURIComponent;

export interface IssueFilters {
  status: IssueStatus | 'all';
  sort: 'last_seen' | 'first_seen' | 'events';
  q?: string;
  level?: Level;
  release?: string;
  environment?: string;
}

export function issuesQueryString(f: IssueFilters, cursor?: string): string {
  const p = new URLSearchParams({ status: f.status, sort: f.sort });
  if (f.q) p.set('q', f.q);
  if (f.level) p.set('level', f.level);
  if (f.release) p.set('release', f.release);
  if (f.environment) p.set('environment', f.environment);
  if (cursor) p.set('cursor', cursor);
  return p.toString();
}

export const api = {
  setupStatus: () => request<{ setupRequired: boolean }>('GET', '/auth/setup'),
  setup: (body: { email: string; name: string; password: string }) =>
    request<{ user: User }>('POST', '/auth/setup', body),
  login: (body: { email: string; password: string }) =>
    request<{ user: User }>('POST', '/auth/login', body),
  logout: () => request<undefined>('POST', '/auth/logout'),
  me: () => request<Me>('GET', '/auth/me'),
  issues: (projectId: string, f: IssueFilters, cursor?: string, signal?: AbortSignal) =>
    request<IssueList>(
      'GET',
      `/projects/${enc(projectId)}/issues?${issuesQueryString(f, cursor)}`,
      undefined,
      signal ? { signal } : {},
    ),
  issue: (issueId: string) => request<IssueDetail>('GET', `/issues/${enc(issueId)}`),
  issueEvents: (issueId: string, cursor?: string) =>
    request<EventList>(
      'GET',
      `/issues/${enc(issueId)}/events${cursor ? `?cursor=${enc(cursor)}` : ''}`,
    ),
  issueEvent: (issueId: string, eventId: string) =>
    request<{ receivedAt: string; event: StoredEvent }>(
      'GET',
      `/issues/${enc(issueId)}/events/${enc(eventId)}`,
    ),
  issueCounts: (issueId: string, range: CountsRange) =>
    request<Counts>('GET', `/issues/${enc(issueId)}/counts?range=${range}`),
  issueTags: (issueId: string) =>
    request<{ tags: TagDistribution[] }>('GET', `/issues/${enc(issueId)}/tags`),
  setIssueStatus: (issueId: string, body: StatusChange) =>
    request<Issue>('POST', `/issues/${enc(issueId)}/status`, body),
  issueSummary: (projectId: string) =>
    request<IssueSummary>('GET', `/projects/${enc(projectId)}/issues/summary`),
  createProject: (body: { name: string; slug: string }) =>
    request<{ id: string; slug: string; name: string; dsn: string }>('POST', '/projects', body),
  keys: (projectId: string) =>
    request<{ keys: PublicKey[] }>('GET', `/projects/${enc(projectId)}/keys`),
};
