import { describe, expect, it } from 'vitest';
import {
  decideTransition,
  RESOLVE_CLOCK_SKEW_MS,
  type IncomingEvent,
  type IssueState,
} from '../src/worker/transitions.js';

// A fake clock: every time is relative to T0.
const T0 = Date.parse('2026-12-10T12:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000);
const ev = (
  minutes: number,
  release: string | null = null,
  occurredMinutes = minutes,
): IncomingEvent => ({
  release,
  receivedAt: at(minutes),
  occurredAt: at(occurredMinutes),
});
const state = (s: Partial<IssueState>): IssueState => ({
  status: 'unresolved',
  eventCount: 10,
  resolvedAt: null,
  resolvedInRelease: null,
  ignoredUntil: null,
  ...s,
});
const never = () => false;

describe('unresolved issues', () => {
  it('never transition', () => {
    expect(decideTransition(state({}), [ev(1)], never)).toBeUndefined();
  });
});

describe('resolved → regression', () => {
  const resolved = state({ status: 'resolved', resolvedAt: at(0) });

  it('a new event after the resolution re-opens it, at that event', () => {
    expect(decideTransition(resolved, [ev(3), ev(2)], never)).toEqual({
      kind: 'regressed',
      at: at(2),
    });
  });

  it('events received before the resolution (queue backlog) do not', () => {
    expect(decideTransition(resolved, [ev(-1)], never)).toBeUndefined();
  });

  it('events captured well before the resolution and delivered late (offline clients) do not', () => {
    expect(decideTransition(resolved, [ev(10, null, -60)], never)).toBeUndefined();
  });

  it('tolerates client clocks a bit behind', () => {
    const skewMin = RESOLVE_CLOCK_SKEW_MS / 60_000;
    expect(decideTransition(resolved, [ev(1, null, 1 - skewMin)], never)).toBeDefined();
  });

  it('nothing happens without events', () => {
    expect(decideTransition(resolved, [], never)).toBeUndefined();
  });
});

describe('resolved in next release', () => {
  const resolved = state({ status: 'resolved', resolvedAt: at(0), resolvedInRelease: 'app@1.2.0' });
  const newer = (r: string) => r === 'app@1.3.0';

  it('events of the same or older releases do not re-open it', () => {
    expect(
      decideTransition(resolved, [ev(5, 'app@1.2.0'), ev(6, 'app@1.1.0')], newer),
    ).toBeUndefined();
  });

  it('events without a release do not re-open it', () => {
    expect(decideTransition(resolved, [ev(5, null)], newer)).toBeUndefined();
  });

  it('an event of a newer release does', () => {
    expect(decideTransition(resolved, [ev(5, 'app@1.2.0'), ev(7, 'app@1.3.0')], newer)).toEqual({
      kind: 'regressed',
      at: at(7),
    });
  });
});

describe('ignored', () => {
  it('forever: stays ignored', () => {
    expect(
      decideTransition(state({ status: 'ignored', eventCount: 1e6 }), [ev(1)], never),
    ).toBeUndefined();
  });

  it('until an absolute event count: re-opens when the count is reached, at the event that reached it', () => {
    const s = (eventCount: number) =>
      state({ status: 'ignored', eventCount, ignoredUntil: { untilEventCount: 50 } });
    expect(decideTransition(s(49), [ev(1)], never)).toBeUndefined();
    // Batch of 3 took the count 48 → 51: the 2nd event (count 50) re-opened it.
    expect(decideTransition(s(51), [ev(1), ev(2), ev(3)], never)).toEqual({
      kind: 'unignored',
      at: at(2),
      reason: 'event_count',
    });
    expect(decideTransition(s(50), [ev(4)], never)).toMatchObject({ reason: 'event_count' });
    // Overshot by an earlier batch (cannot happen without a race): first event of this one.
    expect(decideTransition(s(80), [ev(5), ev(6)], never)).toMatchObject({ at: at(5) });
  });

  it('until a date: the first event at or after it re-opens', () => {
    const s = state({ status: 'ignored', ignoredUntil: { untilDate: at(60).toISOString() } });
    expect(decideTransition(s, [ev(59)], never)).toBeUndefined();
    expect(decideTransition(s, [ev(59), ev(61), ev(60)], never)).toEqual({
      kind: 'unignored',
      at: at(60),
      reason: 'date',
    });
  });

  it('with both conditions, the first one met wins', () => {
    const s = (untilDateMin: number) =>
      state({
        status: 'ignored',
        eventCount: 12,
        ignoredUntil: { untilEventCount: 12, untilDate: at(untilDateMin).toISOString() },
      });
    // The count is reached by the last event (minute 40).
    expect(decideTransition(s(30), [ev(31), ev(40)], never)).toMatchObject({
      reason: 'date',
      at: at(31),
    });
    expect(decideTransition(s(50), [ev(20), ev(40)], never)).toMatchObject({
      reason: 'event_count',
      at: at(40),
    });
  });
});
