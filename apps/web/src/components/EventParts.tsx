import type { ReactNode } from 'react';
import type { Breadcrumb, NameVersion, StoredEvent, TagDistribution } from '../types';
import { formatAbsolute, RelativeTime } from './RelativeTime';

const time = new Intl.DateTimeFormat('en', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
  hour12: false,
});

function clock(iso: string | undefined): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : time.format(t);
}

const dataText = (v: string | number | boolean | null) => (v === null ? 'null' : String(v));

/** Breadcrumbs timeline, oldest first (as the SDK recorded them). */
export function Breadcrumbs({ crumbs }: { crumbs: Breadcrumb[] }) {
  return (
    <section aria-labelledby="crumbs-heading" className="section">
      <h2 id="crumbs-heading">Breadcrumbs</h2>
      {crumbs.length === 0 ? (
        <p className="muted">No breadcrumbs were recorded before this error.</p>
      ) : (
        <ol className="crumbs">
          {crumbs.map((c, i) => (
            <li key={i} className="crumb">
              <time
                className="crumb-time"
                dateTime={c.timestamp}
                title={c.timestamp ? formatAbsolute(c.timestamp) : undefined}
              >
                {clock(c.timestamp)}
              </time>
              <span className="badge">{c.category ?? 'custom'}</span>
              {c.level && c.level !== 'info' && (
                <span className={`level level-${c.level}`}>{c.level}</span>
              )}
              <span className="crumb-msg">{c.message ?? ''}</span>
              {c.data && Object.keys(c.data).length > 0 && (
                <span className="crumb-data">
                  {Object.entries(c.data).map(([k, v]) => (
                    <code key={k}>
                      {k}={dataText(v)}
                    </code>
                  ))}
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

const nv = (x: NameVersion | undefined) =>
  x ? [x.name, x.version].filter((s) => s !== undefined && s !== '').join(' ') : '';

/**
 * Context of one event. URLs are shown as text, never as links: they come from the
 * instrumented app and could be `javascript:` URLs.
 */
export function EventContext({ event, receivedAt }: { event: StoredEvent; receivedAt?: string }) {
  const rows: [string, string | ReactNode][] = [];
  const add = (k: string, v: string | undefined) => {
    if (v) rows.push([k, v]);
  };
  if (event.timestamp) rows.push(['Occurred', <RelativeTime key="t" iso={event.timestamp} />]);
  if (receivedAt) rows.push(['Received', <RelativeTime key="r" iso={receivedAt} />]);
  add('Release', event.release);
  add('Environment', event.environment);
  add('Platform', event.platform);
  add('User id', event.user?.id);
  add('URL', event.context?.url);
  add('Route', event.context?.route);
  add('Runtime', nv(event.context?.runtime));
  add('OS', nv(event.context?.os));
  add('Browser', nv(event.context?.browser));
  add('SDK', nv(event.sdk));
  const tags = Object.entries(event.tags ?? {});
  const extra = event.extra && Object.keys(event.extra).length > 0 ? event.extra : undefined;
  return (
    <section aria-labelledby="context-heading" className="section">
      <h2 id="context-heading">Context</h2>
      <dl className="kv">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
        {tags.map(([k, v]) => (
          <div key={`tag:${k}`}>
            <dt>
              <span className="muted">tag </span>
              {k}
            </dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {extra && (
        <details>
          <summary>Extra data</summary>
          <pre className="code">{JSON.stringify(extra, null, 2)}</pre>
        </details>
      )}
    </section>
  );
}

const pct = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 0 });

/** Top values per tag across all events of the issue. */
export function TagsPanel({ tags }: { tags: TagDistribution[] }) {
  return (
    <section aria-labelledby="tags-heading" className="section">
      <h2 id="tags-heading">Tags</h2>
      {tags.length === 0 ? (
        <p className="muted">No tags on these events.</p>
      ) : (
        tags.map((t) => (
          <div key={t.key} className="tag">
            <h3>{t.key}</h3>
            <ul>
              {t.values.map((v) => {
                const share = t.total > 0 ? v.count / t.total : 0;
                return (
                  <li key={v.value}>
                    <span className="tag-value">{v.value}</span>
                    <svg className="tag-bar" width="80" height="6" aria-hidden="true">
                      <rect className="tag-bar-bg" width="80" height="6" rx="3" />
                      <rect width={Math.max(2, share * 80)} height="6" rx="3" />
                    </svg>
                    <span className="tag-pct">{pct.format(share)}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}
