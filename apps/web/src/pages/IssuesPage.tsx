import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { api, type IssueFilters } from '../api';
import { ErrorNotice } from '../components/ErrorNotice';
import { RelativeTime } from '../components/RelativeTime';
import { Sparkline } from '../components/Sparkline';
import { Link, useRouter } from '../router';
import type { IssueListItem, IssueStatus, Level, ProjectRef, PublicKey } from '../types';

const STATUSES: { value: IssueStatus | 'all'; label: string }[] = [
  { value: 'unresolved', label: 'Unresolved' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'ignored', label: 'Ignored' },
  { value: 'all', label: 'All' },
];
const SORTS: { value: IssueFilters['sort']; label: string }[] = [
  { value: 'last_seen', label: 'Last seen' },
  { value: 'first_seen', label: 'First seen' },
  { value: 'events', label: 'Events' },
];
const LEVELS: Level[] = ['fatal', 'error', 'warning', 'info'];

const oneOf = <T extends string>(v: string | null, values: readonly T[], fallback: T): T =>
  values.includes(v as T) ? (v as T) : fallback;

/** Filters come from the URL so every view is a shareable link; unknown values are ignored. */
export function filtersFromSearch(s: URLSearchParams): IssueFilters {
  const f: IssueFilters = {
    status: oneOf(
      s.get('status'),
      STATUSES.map((x) => x.value),
      'unresolved',
    ),
    sort: oneOf(
      s.get('sort'),
      SORTS.map((x) => x.value),
      'last_seen',
    ),
  };
  const q = s.get('q')?.trim();
  if (q) f.q = q.slice(0, 200);
  const level = s.get('level');
  if (level && LEVELS.includes(level as Level)) f.level = level as Level;
  const release = s.get('release');
  if (release) f.release = release.slice(0, 200);
  const environment = s.get('environment');
  if (environment) f.environment = environment.slice(0, 200);
  return f;
}

/** The URL for `f`, leaving defaults out so links stay short. */
export function searchFromFilters(f: IssueFilters): string {
  const p = new URLSearchParams();
  if (f.status !== 'unresolved') p.set('status', f.status);
  if (f.sort !== 'last_seen') p.set('sort', f.sort);
  if (f.q) p.set('q', f.q);
  if (f.level) p.set('level', f.level);
  if (f.release) p.set('release', f.release);
  if (f.environment) p.set('environment', f.environment);
  const s = p.toString();
  return s ? `?${s}` : '';
}

const fmt = new Intl.NumberFormat('en');

export function IssuesPage({ project }: { project: ProjectRef }) {
  const { location, navigate } = useRouter();
  const filters = filtersFromSearch(location.search);
  const base = `/projects/${encodeURIComponent(project.id)}/issues`;
  /** Navigate to the same list with some filters changed (`undefined` removes one). */
  const go = (
    patch: { [K in keyof IssueFilters]?: IssueFilters[K] | undefined },
    replace = false,
  ) => {
    const next = { ...filters, ...patch } as IssueFilters;
    navigate(base + searchFromFilters(next), { replace });
  };

  // The search box edits a draft; it resets when the URL's `q` changes (back/forward, a link).
  const [draft, setDraft] = useState({ of: filters.q, value: filters.q ?? '' });
  const q = draft.of === filters.q ? draft.value : (filters.q ?? '');
  const setQ = (value: string) => {
    setDraft({ of: filters.q, value });
  };

  const summary = useQuery({
    queryKey: ['issues-summary', project.id],
    queryFn: () => api.issueSummary(project.id),
  });
  const issues = useInfiniteQuery({
    queryKey: ['issues', project.id, filters],
    queryFn: ({ pageParam, signal }) => api.issues(project.id, filters, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // Changing a filter keeps the previous rows on screen (dimmed) instead of a loading flash;
    // never across projects, where they would be misleading.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === project.id ? keepPreviousData(prev) : undefined,
  });

  const submitSearch = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const v = q.trim();
    go({ q: v === '' ? undefined : v }, true);
  };

  const rows = issues.data?.pages.flatMap((p) => p.issues) ?? [];
  const total = summary.data
    ? summary.data.unresolved + summary.data.resolved + summary.data.ignored
    : undefined;
  const narrowed =
    filters.q !== undefined ||
    filters.level !== undefined ||
    filters.release !== undefined ||
    filters.environment !== undefined;

  return (
    <div className="page">
      <div className="page-head">
        <h1>
          Issues <span className="muted">· {project.name}</span>
        </h1>
      </div>

      <nav aria-label="Issue status" className="tabs">
        {STATUSES.map((s) => {
          const count =
            s.value === 'all' ? total : summary.data ? summary.data[s.value] : undefined;
          return (
            <Link
              key={s.value}
              to={base + searchFromFilters({ ...filters, status: s.value })}
              className="tab"
              aria-current={filters.status === s.value ? 'page' : undefined}
            >
              {s.label}
              {count !== undefined && <span className="tab-count">{fmt.format(count)}</span>}
            </Link>
          );
        })}
      </nav>

      <div className="toolbar">
        <form role="search" className="search" onSubmit={submitSearch}>
          <label className="field-inline">
            <span className="visually-hidden">Search issues</span>
            <input
              type="search"
              placeholder="Search title or culprit"
              maxLength={200}
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
              }}
            />
          </label>
          <button type="submit" className="button">
            Search
          </button>
        </form>
        <label className="field-inline">
          Level
          <select
            value={filters.level ?? ''}
            onChange={(e) => {
              go({ level: e.target.value === '' ? undefined : (e.target.value as Level) });
            }}
          >
            <option value="">Any</option>
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label className="field-inline">
          Sort by
          <select
            value={filters.sort}
            onChange={(e) => {
              go({ sort: e.target.value as IssueFilters['sort'] });
            }}
          >
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {(filters.release !== undefined || filters.environment !== undefined) && (
        <ul className="chips" aria-label="Active filters">
          {filters.release !== undefined && (
            <li className="chip">
              release: {filters.release}
              <button
                type="button"
                aria-label={`Remove release filter ${filters.release}`}
                onClick={() => {
                  go({ release: undefined });
                }}
              >
                ×
              </button>
            </li>
          )}
          {filters.environment !== undefined && (
            <li className="chip">
              environment: {filters.environment}
              <button
                type="button"
                aria-label={`Remove environment filter ${filters.environment}`}
                onClick={() => {
                  go({ environment: undefined });
                }}
              >
                ×
              </button>
            </li>
          )}
        </ul>
      )}

      {issues.isPending ? (
        <p className="muted" role="status">
          Loading issues…
        </p>
      ) : issues.data === undefined ? (
        <ErrorNotice
          error={issues.error}
          onRetry={() => {
            void issues.refetch();
          }}
        />
      ) : rows.length === 0 ? (
        total === 0 && !narrowed ? (
          <NoEventsYet projectId={project.id} />
        ) : (
          <div className="empty">
            <h2>No {filters.status === 'all' ? '' : `${filters.status} `}issues</h2>
            {narrowed ? (
              <>
                <p className="muted">Nothing matches these filters.</p>
                <button
                  type="button"
                  className="button"
                  onClick={() => {
                    go({
                      q: undefined,
                      level: undefined,
                      release: undefined,
                      environment: undefined,
                    });
                  }}
                >
                  Clear filters
                </button>
              </>
            ) : (
              <p className="muted">
                {filters.status === 'unresolved'
                  ? 'All caught up. New errors will show up here.'
                  : 'Try another tab.'}
              </p>
            )}
          </div>
        )
      ) : (
        <>
          <IssueTable issues={rows} busy={issues.isPlaceholderData} />
          {issues.isFetchNextPageError && (
            <ErrorNotice
              error={issues.error}
              onRetry={() => {
                void issues.fetchNextPage();
              }}
            />
          )}
          {issues.hasNextPage && !issues.isFetchNextPageError && (
            <div className="more">
              <button
                type="button"
                className="button"
                disabled={issues.isFetchingNextPage}
                onClick={() => {
                  void issues.fetchNextPage();
                }}
              >
                {issues.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function IssueTable({ issues, busy }: { issues: IssueListItem[]; busy: boolean }) {
  return (
    <table className="issues" aria-busy={busy}>
      <caption className="visually-hidden">Issues</caption>
      <thead>
        <tr>
          <th scope="col">Issue</th>
          <th scope="col" className="col-graph">
            Last 24 hours
          </th>
          <th scope="col" className="col-num">
            Events
          </th>
          <th scope="col">Last seen</th>
          <th scope="col">First seen</th>
        </tr>
      </thead>
      <tbody>
        {issues.map((i) => {
          const last24 = i.stats24h.reduce((a, b) => a + b, 0);
          return (
            <tr key={i.id}>
              <td>
                <div className="issue-title">
                  <span className={`level level-${i.level}`}>{i.level}</span>
                  <Link to={`/issues/${encodeURIComponent(i.id)}`}>{i.title}</Link>
                  {i.regressedAt !== null && i.status === 'unresolved' && (
                    <span className="badge badge-warn">regressed</span>
                  )}
                  {i.status !== 'unresolved' && <span className="badge">{i.status}</span>}
                </div>
                {i.culprit !== null && <div className="culprit">{i.culprit}</div>}
              </td>
              <td className="col-graph">
                <Sparkline
                  points={i.stats24h}
                  label={`${fmt.format(last24)} events in the last 24 hours`}
                />
              </td>
              <td className="col-num">{fmt.format(i.eventCount)}</td>
              <td>
                <RelativeTime iso={i.lastSeen} />
              </td>
              <td>
                <RelativeTime iso={i.firstSeen} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * The DSN to show: the API's, or, when the server has no FARO_PUBLIC_URL, one built from the
 * dashboard's own origin (usually the same server).
 */
export function dsnToShow(
  keys: PublicKey[],
  projectId: string,
  origin: string,
): { dsn: string; guessed: boolean } | null {
  const key = keys.find((k) => k.revokedAt === null);
  if (!key) return null;
  if (key.dsn !== null) return { dsn: key.dsn, guessed: false };
  const u = new URL(origin);
  return { dsn: `${u.protocol}//${key.publicKey}@${u.host}/${projectId}`, guessed: true };
}

/** First-run empty state: the next step is sending an event, so show the DSN. */
function NoEventsYet({ projectId }: { projectId: string }) {
  const keys = useQuery({ queryKey: ['keys', projectId], queryFn: () => api.keys(projectId) });
  const shown = keys.data ? dsnToShow(keys.data.keys, projectId, window.location.origin) : null;
  return (
    <div className="empty">
      <h2>No events yet</h2>
      <p className="muted">Install the SDK in your app and errors will show up here.</p>
      {shown !== null && (
        <>
          <pre className="code">
            <code>{`npm install @gonzalolavin99/faro-node

import * as faro from '@gonzalolavin99/faro-node';
faro.init({ dsn: '${shown.dsn}' });`}</code>
          </pre>
          {shown.guessed && (
            <p className="hint">
              This address is guessed from your browser. Set FARO_PUBLIC_URL on the server to the
              URL your apps reach it at.
            </p>
          )}
        </>
      )}
    </div>
  );
}
