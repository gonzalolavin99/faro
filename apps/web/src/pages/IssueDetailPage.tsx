import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { api, ApiError } from '../api';
import { ErrorNotice } from '../components/ErrorNotice';
import { Breadcrumbs, EventContext, TagsPanel } from '../components/EventParts';
import { formatAbsolute, RelativeTime } from '../components/RelativeTime';
import { Sparkline } from '../components/Sparkline';
import { StackTrace } from '../components/StackTrace';
import { Link, useRouter } from '../router';
import type { CountsRange, Issue, IssueDetail, StatusChange, StoredEvent } from '../types';
import { NotFoundPage } from './OtherPages';

const RANGES: CountsRange[] = ['24h', '7d', '30d', '90d'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fmt = new Intl.NumberFormat('en');

/** "Ignored until 1,240 events or Dec 12, 2026" etc. */
export function statusText(i: Issue): string {
  if (i.status === 'resolved') {
    return i.resolvedInRelease
      ? `Resolved in the release after ${i.resolvedInRelease}`
      : 'Resolved';
  }
  if (i.status === 'ignored') {
    const parts: string[] = [];
    if (i.ignoredUntil?.untilEventCount !== undefined) {
      parts.push(`${fmt.format(i.ignoredUntil.untilEventCount)} events`);
    }
    if (i.ignoredUntil?.untilDate !== undefined)
      parts.push(formatAbsolute(i.ignoredUntil.untilDate));
    return parts.length > 0 ? `Ignored until ${parts.join(' or ')}` : 'Ignored forever';
  }
  return i.regressedAt !== null ? 'Unresolved (regressed)' : 'Unresolved';
}

export function IssueDetailPage({ issueId }: { issueId: string }) {
  const { location } = useRouter();
  const eventParam = location.search.get('event');
  const eventId = eventParam !== null && UUID.test(eventParam) ? eventParam : undefined;
  const rangeParam = location.search.get('range');
  const range = RANGES.includes(rangeParam as CountsRange) ? (rangeParam as CountsRange) : '24h';
  const base = `/issues/${encodeURIComponent(issueId)}`;
  const link = (patch: { event?: string | undefined; range?: CountsRange }) => {
    const p = new URLSearchParams();
    const ev = 'event' in patch ? patch.event : eventId;
    const r = patch.range ?? range;
    if (ev) p.set('event', ev);
    if (r !== '24h') p.set('range', r);
    const s = p.toString();
    return s ? `${base}?${s}` : base;
  };

  const issue = useQuery({ queryKey: ['issue', issueId], queryFn: () => api.issue(issueId) });
  const selected = useQuery({
    queryKey: ['issue-event', issueId, eventId],
    queryFn: () => api.issueEvent(issueId, eventId ?? ''),
    enabled: eventId !== undefined,
  });

  if (issue.isPending) {
    return (
      <p className="page muted" role="status">
        Loading issue…
      </p>
    );
  }
  if (issue.isError) {
    return issue.error instanceof ApiError && issue.error.status === 404 ? (
      <NotFoundPage what="Issue" />
    ) : (
      <div className="page">
        <ErrorNotice
          error={issue.error}
          onRetry={() => {
            void issue.refetch();
          }}
        />
      </div>
    );
  }
  const i = issue.data;

  let event: StoredEvent | null = i.latestEvent;
  let receivedAt: string | undefined;
  let eventState: 'latest' | 'selected' | 'loading' | 'error' = 'latest';
  if (eventId !== undefined) {
    if (selected.isPending) eventState = 'loading';
    else if (selected.isError) eventState = 'error';
    else {
      event = selected.data.event;
      receivedAt = selected.data.receivedAt;
      eventState = 'selected';
    }
  }

  return (
    <div className="page detail">
      <p>
        <Link to={`/projects/${encodeURIComponent(i.projectId)}/issues`}>← Issues</Link>
      </p>
      <header className="detail-head">
        <div className="issue-title">
          <span className={`level level-${i.level}`}>{i.level}</span>
          <h1 className="issue-heading">{i.title}</h1>
        </div>
        {i.culprit !== null && <p className="culprit">{i.culprit}</p>}
        <p className="status-line">
          <span
            className={i.status === 'unresolved' && i.regressedAt ? 'badge badge-warn' : 'badge'}
          >
            {statusText(i)}
          </span>
        </p>
        <TriageActions issue={i} />
      </header>

      <dl className="stats">
        <div>
          <dt>Events</dt>
          <dd>{fmt.format(i.eventCount)}</dd>
        </div>
        <div>
          <dt>First seen</dt>
          <dd>
            <RelativeTime iso={i.firstSeen} />
            {i.firstRelease && <span className="muted"> in {i.firstRelease}</span>}
          </dd>
        </div>
        <div>
          <dt>Last seen</dt>
          <dd>
            <RelativeTime iso={i.lastSeen} />
            {i.lastRelease && <span className="muted"> in {i.lastRelease}</span>}
          </dd>
        </div>
      </dl>

      <Trend issueId={issueId} range={range} rangeLink={(r) => link({ range: r })} />

      <div className="detail-grid">
        <div className="detail-main">
          <h2 className="event-heading">
            {eventState === 'selected' ? 'Selected event' : 'Latest event'}
            {eventId !== undefined && (
              <>
                {' '}
                <Link to={link({ event: undefined })} className="small">
                  show latest
                </Link>
              </>
            )}
          </h2>
          {eventState === 'loading' ? (
            <p className="muted" role="status">
              Loading event…
            </p>
          ) : eventState === 'error' ? (
            <ErrorNotice error={selected.error} />
          ) : event === null ? (
            <p className="muted">No events stored for this issue (they may have expired).</p>
          ) : (
            <EventView key={event.eventId ?? 'latest'} event={event} receivedAt={receivedAt} />
          )}
          <EventsTable
            issueId={issueId}
            selected={eventId ?? i.latestEvent?.eventId}
            eventLink={(id) => link({ event: id })}
          />
        </div>
        <aside className="detail-side">
          <Tags issueId={issueId} />
          <WhyGrouped issue={i} />
        </aside>
      </div>
    </div>
  );
}

function EventView({ event, receivedAt }: { event: StoredEvent; receivedAt?: string | undefined }) {
  return (
    <>
      {event.exception ? (
        <StackTrace exception={event.exception} />
      ) : (
        <section className="section" aria-label="Message">
          <pre className="code message">{event.message ?? ''}</pre>
        </section>
      )}
      <Breadcrumbs crumbs={event.breadcrumbs ?? []} />
      <EventContext event={event} {...(receivedAt ? { receivedAt } : {})} />
    </>
  );
}

// Computed on click: "for 24 hours" starts when the button is pressed.
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
const IGNORE_OPTIONS: [string, () => StatusChange][] = [
  ['Forever', () => ({ status: 'ignored' })],
  ['Until 10 more events', () => ({ status: 'ignored', untilEvents: 10 })],
  ['Until 100 more events', () => ({ status: 'ignored', untilEvents: 100 })],
  ['For 24 hours', () => ({ status: 'ignored', untilDate: inDays(1) })],
  ['For 7 days', () => ({ status: 'ignored', untilDate: inDays(7) })],
];

function TriageActions({ issue }: { issue: IssueDetail }) {
  const qc = useQueryClient();
  const menu = useRef<HTMLDetailsElement>(null);
  const change = useMutation({
    mutationFn: (body: StatusChange) => api.setIssueStatus(issue.id, body),
    onSuccess: (updated) => {
      qc.setQueryData<IssueDetail>(['issue', issue.id], (old) =>
        old ? { ...old, ...updated } : old,
      );
      // Lists and tab counts of the project are now stale.
      void qc.invalidateQueries({ queryKey: ['issues', issue.projectId] });
      void qc.invalidateQueries({ queryKey: ['issues-summary', issue.projectId] });
      if (menu.current) menu.current.open = false;
    },
  });
  const run = (body: StatusChange) => {
    change.mutate(body);
  };
  return (
    <div className="actions">
      {issue.status === 'unresolved' ? (
        <>
          <button
            type="button"
            className="button button-primary"
            disabled={change.isPending}
            onClick={() => {
              run({ status: 'resolved' });
            }}
          >
            Resolve
          </button>
          <button
            type="button"
            className="button"
            disabled={change.isPending}
            onClick={() => {
              run({ status: 'resolved', inNextRelease: true });
            }}
          >
            Resolve in next release
          </button>
          <details className="menu" ref={menu}>
            <summary className="button">Ignore…</summary>
            <div className="menu-items">
              {IGNORE_OPTIONS.map(([label, body]) => (
                <button
                  key={label}
                  type="button"
                  className="button"
                  disabled={change.isPending}
                  onClick={() => {
                    run(body());
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </details>
        </>
      ) : (
        <button
          type="button"
          className="button"
          disabled={change.isPending}
          onClick={() => {
            run({ status: 'unresolved' });
          }}
        >
          Reopen
        </button>
      )}
      {change.isError && <ErrorNotice error={change.error} />}
    </div>
  );
}

function Trend({
  issueId,
  range,
  rangeLink,
}: {
  issueId: string;
  range: CountsRange;
  rangeLink: (r: CountsRange) => string;
}) {
  const counts = useQuery({
    queryKey: ['issue-counts', issueId, range],
    queryFn: () => api.issueCounts(issueId, range),
  });
  const points = counts.data?.points.map((p) => p.count) ?? [];
  const total = points.reduce((a, b) => a + b, 0);
  return (
    <section aria-labelledby="trend-heading" className="section">
      <div className="section-head">
        <h2 id="trend-heading">Events over time</h2>
        <nav aria-label="Time range" className="segmented">
          {RANGES.map((r) => (
            <Link
              key={r}
              to={rangeLink(r)}
              replace
              className="button"
              aria-current={r === range ? 'true' : undefined}
            >
              {r}
            </Link>
          ))}
        </nav>
      </div>
      {counts.isError ? (
        <ErrorNotice error={counts.error} />
      ) : (
        <Sparkline
          points={points}
          width={720}
          height={64}
          label={
            counts.data
              ? `${fmt.format(total)} events in the last ${range}, per ${counts.data.interval}`
              : 'Loading events over time'
          }
        />
      )}
    </section>
  );
}

function EventsTable({
  issueId,
  selected,
  eventLink,
}: {
  issueId: string;
  selected: string | undefined;
  eventLink: (id: string) => string;
}) {
  const events = useInfiniteQuery({
    queryKey: ['issue-events', issueId],
    queryFn: ({ pageParam }) => api.issueEvents(issueId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = events.data?.pages.flatMap((p) => p.events) ?? [];
  return (
    <section aria-labelledby="events-heading" className="section">
      <h2 id="events-heading">Events</h2>
      {events.isPending ? (
        <p className="muted" role="status">
          Loading events…
        </p>
      ) : events.data === undefined ? (
        <ErrorNotice error={events.error} />
      ) : rows.length === 0 ? (
        <p className="muted">No events stored.</p>
      ) : (
        <>
          <table className="issues events">
            <caption className="visually-hidden">Events of this issue, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Received</th>
                <th scope="col">Message</th>
                <th scope="col">Release</th>
                <th scope="col">Environment</th>
                <th scope="col">User</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.eventId} aria-current={e.eventId === selected ? 'true' : undefined}>
                  <td>
                    <Link to={eventLink(e.eventId)} aria-label={`Event ${e.eventId}`}>
                      <RelativeTime iso={e.receivedAt} />
                    </Link>
                  </td>
                  <td className="event-msg">{e.message ?? ''}</td>
                  <td>{e.release ?? ''}</td>
                  <td>{e.environment ?? ''}</td>
                  <td>{e.userId ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {events.isFetchNextPageError && <ErrorNotice error={events.error} />}
          {events.hasNextPage && (
            <div className="more">
              <button
                type="button"
                className="button"
                disabled={events.isFetchingNextPage}
                onClick={() => {
                  void events.fetchNextPage();
                }}
              >
                {events.isFetchingNextPage ? 'Loading…' : 'Load more events'}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Tags({ issueId }: { issueId: string }) {
  const tags = useQuery({
    queryKey: ['issue-tags', issueId],
    queryFn: () => api.issueTags(issueId),
  });
  if (tags.isError) return <ErrorNotice error={tags.error} />;
  if (!tags.data) {
    return (
      <p className="muted" role="status">
        Loading tags…
      </p>
    );
  }
  return <TagsPanel tags={tags.data.tags} />;
}

function WhyGrouped({ issue }: { issue: IssueDetail }) {
  return (
    <section className="section">
      <details>
        <summary>Why these events are grouped</summary>
        <p className="muted small">
          Fingerprint v{issue.fingerprintVersion} of:
          {issue.mergedFingerprints > 0 &&
            ` (plus ${String(issue.mergedFingerprints)} merged ${issue.mergedFingerprints === 1 ? 'fingerprint' : 'fingerprints'})`}
        </p>
        <pre className="code">{issue.fingerprintInput}</pre>
      </details>
    </section>
  );
}
