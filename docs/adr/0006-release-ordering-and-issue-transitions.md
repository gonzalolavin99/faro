# 0006. Release ordering and issue transitions (regressions, ignore conditions)

- Status: accepted
- Date: 2026-12-10
- Task: FA-19

## Context

A resolved issue must re-open when the bug comes back (a **regression**), and an ignored issue must re-open when its condition is met. Three questions had no answer in the plan:

1. Which release is "newer"? Versions are free text: `1.4.2`, `api@2.0.0-rc.1`, a commit hash, a date.
2. Which events count as "after" a resolution? Queues have backlogs, browsers send events captured while offline, and client clocks drift.
3. How does this fit the batched, concurrent worker (ADR 0005) without extra locks or lost transitions?

## Decision

**Release order.** Two versions compare by semver 2.0.0 precedence when both parse, with an optional `name@` prefix (which must be equal) and optional `v`; build metadata is ignored. Otherwise (commit hashes, different names, dates) they compare by when faro first saw them (`releases.created_at`, then id); a version never seen counts as the newest. "Resolve in next release" records the newest release by this order among the 500 most recently seen, so a hotfix of an old line (`1.9.1` after `2.0.0`) never becomes the baseline.

**Regression** (status `resolved`): an event re-opens the issue when

- it was **received** after `resolved_at` (events already queued at resolution time do not count), and
- it **occurred** no earlier than `resolved_at` − 5 minutes (events captured before the fix and delivered late do not count; 5 minutes absorb clocks running behind), and
- if the issue was resolved "in next release", its release is **newer** than `resolved_in_release`. Events without a release cannot prove they run the new code and do not re-open it.

The issue becomes `unresolved`, `regressed_at` = the receive time of the first qualifying event, and `resolved_at`, `resolved_in_release` and `ignored_until` are cleared.

**Ignore conditions** (status `ignored`): `untilEventCount` is an **absolute** `event_count` (the API stores count at ignore time + N); the issue re-opens when the count reaches it. `untilDate` re-opens it on the first event received at or after that time (event-driven: no timer). With both, the first condition met wins. Without conditions, ignored is forever. Re-opening clears `ignored_until`; it is not a regression.

**In the worker.** The count updates of the batch (one per issue, ADR 0005) return the issue's status columns (`RETURNING`), so no extra read is needed and the row is already locked by the transaction. A pure function (`worker/transitions.ts`) decides the transition from that state and the batch's events (release, received and occurred time); the update runs in the same transaction, in issue id order. Times come from the events, never the wall clock, so tests use a fake clock and redeliveries decide the same way. Batches report transitions (`BatchOutcome.transitions`) for alerts (FA-20, written to the outbox in the same transaction).

## Alternatives considered

| Option | Why not |
|---|---|
| Any event after resolution regresses, by receive time only | Offline browsers and retries would re-open fixed bugs with stale events. |
| Occurred time only | A client clock behind by hours would hide real regressions; queue backlog would re-open issues. |
| Release order by first-seen only | Hotfixes of old lines and out-of-order deploys would count as "newer". |
| A semver library | ~40 lines cover the precedence rules; no new runtime dependency. |
| Timer job for `untilDate` | Re-opening without new events would be noise; the API documents "first event after". |
| Separate `SELECT … FOR UPDATE` per issue | One more round trip per issue; the count update already locks and returns the row. |

## Consequences

- Concurrent batches serialize on the issue row: exactly one of them sees the `resolved` state and reports the regression (tested with parallel workers).
- An issue resolved in a release that faro never saw (deleted) compares by name as semver, otherwise every release counts as newer.
- Events without a release never regress an issue resolved "in next release"; apps that want that behaviour must send releases.
