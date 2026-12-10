import type { IgnoreCondition, IssueStatus } from '../db/schema.js';

/**
 * Status transitions caused by new events (PLAN §7.4, ADR 0006). Pure: the worker gives the
 * issue's state after counting the batch's events, and the events' release and times.
 */

export interface IssueState {
  status: IssueStatus;
  /** `event_count` after this batch's events were added. */
  eventCount: number;
  resolvedAt: Date | null;
  resolvedInRelease: string | null;
  ignoredUntil: IgnoreCondition | null;
}

export interface IncomingEvent {
  release: string | null;
  receivedAt: Date;
  occurredAt: Date;
}

export type Transition =
  { kind: 'regressed'; at: Date } | { kind: 'unignored'; at: Date; reason: 'event_count' | 'date' };

/**
 * Client clocks may lag: an event that "occurred" this long before the resolution can still
 * be a new occurrence. Older ones were captured before the fix (offline browsers, retries).
 */
export const RESOLVE_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Decide whether the batch's events re-open the issue.
 *
 * - resolved: an event received after the resolution (and not captured before it) re-opens it
 *   as a regression. With `resolvedInRelease` ("resolve in next release") only events of a
 *   release newer than it count; events without a release do not.
 * - ignored with conditions: re-opens when `event_count` reaches `untilEventCount`, or when an
 *   event arrives after `untilDate` (whichever happens first). Without conditions: forever.
 */
export function decideTransition(
  state: IssueState,
  events: readonly IncomingEvent[],
  isNewerThanResolved: (release: string) => boolean,
): Transition | undefined {
  if (events.length === 0) return undefined;
  const byArrival = [...events].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());

  if (state.status === 'resolved') {
    const resolvedAt = state.resolvedAt?.getTime() ?? -Infinity;
    const hit = byArrival.find(
      (e) =>
        e.receivedAt.getTime() > resolvedAt &&
        e.occurredAt.getTime() > resolvedAt - RESOLVE_CLOCK_SKEW_MS &&
        (state.resolvedInRelease === null ||
          (e.release !== null && isNewerThanResolved(e.release))),
    );
    return hit ? { kind: 'regressed', at: hit.receivedAt } : undefined;
  }

  if (state.status === 'ignored' && state.ignoredUntil) {
    const { untilEventCount, untilDate } = state.ignoredUntil;
    const candidates: Transition[] = [];
    if (untilDate !== undefined) {
      const until = Date.parse(untilDate);
      const hit = byArrival.find((e) => e.receivedAt.getTime() >= until);
      if (hit) candidates.push({ kind: 'unignored', at: hit.receivedAt, reason: 'date' });
    }
    if (untilEventCount !== undefined && state.eventCount >= untilEventCount) {
      // The i-th event of the batch brought the count to eventCount - (n - 1 - i): find the
      // one that reached the threshold (clamped: an earlier batch may have overshot it).
      const i = byArrival.length - 1 - (state.eventCount - untilEventCount);
      const hit = byArrival[Math.max(0, i)];
      if (hit) candidates.push({ kind: 'unignored', at: hit.receivedAt, reason: 'event_count' });
    }
    // Whichever condition was met first.
    return candidates.sort((a, b) => a.at.getTime() - b.at.getTime())[0];
  }
  return undefined;
}
