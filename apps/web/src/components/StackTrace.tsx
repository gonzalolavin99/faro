import { useState } from 'react';
import type { ExceptionInfo, Frame } from '../types';

export type StackView = 'original' | 'minified' | 'raw';

/** The exception and its `cause` chain, outermost first. Bounded against cycles/hostile depth. */
export function exceptionChain(e: ExceptionInfo | undefined): ExceptionInfo[] {
  const out: ExceptionInfo[] = [];
  for (let cur = e; cur && out.length < 20; cur = cur.cause) out.push(cur);
  return out;
}

export function frameLocation(f: Frame): string {
  const file = f.file ?? f.module ?? '<unknown>';
  if (f.line === undefined) return file;
  return f.column === undefined
    ? `${file}:${String(f.line)}`
    : `${file}:${String(f.line)}:${String(f.column)}`;
}

/**
 * Stack traces of one event. Frames are listed as the SDK sent them (top of the stack first).
 * Library frames are collapsed when the trace has in-app frames. Everything is rendered as
 * text: file names and function names come from the instrumented app.
 */
export function StackTrace({ exception }: { exception: ExceptionInfo }) {
  const chain = exceptionChain(exception);
  const frames = chain.flatMap((e) => e.stack ?? []);
  const hasMinified = frames.some((f) => f.minified !== undefined);
  const hasRaw = chain.some((e) => e.rawStack !== undefined && e.rawStack !== '');
  const [view, setView] = useState<StackView>('original');
  const [showAll, setShowAll] = useState(false);
  const hasAppFrames = frames.some((f) => f.inApp === true);
  const hidden = hasAppFrames ? frames.filter((f) => f.inApp !== true).length : 0;

  return (
    <section aria-labelledby="stack-heading" className="section">
      <div className="section-head">
        <h2 id="stack-heading">Stack trace</h2>
        {(hasMinified || hasRaw) && (
          <div className="segmented" role="group" aria-label="Stack trace view">
            <ViewButton current={view} value="original" onSelect={setView} label="Original" />
            {hasMinified && (
              <ViewButton current={view} value="minified" onSelect={setView} label="Minified" />
            )}
            {hasRaw && <ViewButton current={view} value="raw" onSelect={setView} label="Raw" />}
          </div>
        )}
        {hidden > 0 && view !== 'raw' && (
          <label className="field-inline">
            <input
              type="checkbox"
              checked={showAll}
              onChange={(e) => {
                setShowAll(e.target.checked);
              }}
            />
            Show {hidden} library {hidden === 1 ? 'frame' : 'frames'}
          </label>
        )}
      </div>
      {chain.map((e, i) => (
        <div key={i} className="exception">
          <p className="exception-title">
            {i > 0 && <span className="muted">Caused by </span>}
            <strong>{e.type ?? 'Error'}</strong>
            {e.message ? `: ${e.message}` : ''}
          </p>
          {view === 'raw' ? (
            <pre className="code raw-stack">{e.rawStack ?? '(no raw stack)'}</pre>
          ) : (
            <FrameList
              frames={e.stack ?? []}
              minified={view === 'minified'}
              showAll={showAll || !hasAppFrames}
              rawStack={e.rawStack}
            />
          )}
        </div>
      ))}
    </section>
  );
}

function ViewButton({
  current,
  value,
  label,
  onSelect,
}: {
  current: StackView;
  value: StackView;
  label: string;
  onSelect: (v: StackView) => void;
}) {
  return (
    <button
      type="button"
      className="button"
      aria-pressed={current === value}
      onClick={() => {
        onSelect(value);
      }}
    >
      {label}
    </button>
  );
}

function FrameList({
  frames,
  minified,
  showAll,
  rawStack,
}: {
  frames: Frame[];
  minified: boolean;
  showAll: boolean;
  rawStack: string | undefined;
}) {
  if (frames.length === 0) {
    return rawStack ? (
      <pre className="code raw-stack">{rawStack}</pre>
    ) : (
      <p className="muted">No stack trace.</p>
    );
  }
  const visible = frames.filter((f) => showAll || f.inApp === true);
  return (
    <ol className="frames">
      {visible.map((f, i) => {
        const shown = minified ? (f.minified ?? f) : f;
        return (
          <li key={i} className={f.inApp === true ? 'frame frame-app' : 'frame'}>
            <span className="frame-fn">{shown.function ?? '<anonymous>'}</span>
            <span className="frame-loc">{frameLocation(shown)}</span>
            {f.inApp === true && <span className="badge">app</span>}
            {f.unresolved === true && (
              <span className="badge badge-warn" title="No source map matched this frame">
                unresolved
              </span>
            )}
            {!minified && f.minified !== undefined && (
              <span className="sr-note muted"> (from {frameLocation(f.minified)})</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
