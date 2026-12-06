# 0005. Process events in batches with per-issue aggregation and ordered locking

- Status: accepted
- Date: 2026-12-06
- Task: FA-10

## Context

During an incident thousands of events per second can share one fingerprint. Updating the same `issues` row and the same `issue_counts_hourly` row once per event serializes all workers on a single row lock and multiplies WAL writes. Several workers also process overlapping sets of issues, which risks deadlocks.

## Decision

- The worker reserves up to `FARO_WORKER_BATCH_SIZE` jobs (default 50) and stores them in **one transaction**:
  1. dedupe all events with one `INSERT … ON CONFLICT DO NOTHING RETURNING` (ADR 0002), dropping in-batch duplicates too;
  2. group the rest by `(project, fingerprint)` and resolve merge aliases with one query;
  3. **one upsert per issue** with `event_count + n`, `least(first_seen)`, `greatest(last_seen)`;
  4. one multi-row insert into `events`;
  5. hourly counters and tag values aggregated in memory, then one upsert each.
- **Lock ordering:** issues are upserted sorted by `(project, fingerprint)`, counters and tags sorted by key, so concurrent batches acquire row locks in the same order.
- **Poison isolation:** if the batch transaction fails, each job is retried alone in its own transaction; only the failing job is nacked (and eventually dead-lettered). Jobs for deleted projects or with malformed payloads are acked and dropped.
- Client timestamps more than 5 minutes in the future are replaced by the receive time.

## Alternatives considered

| Option | Why not |
|---|---|
| One transaction per event | Simplest, but N row updates per hot issue and much more WAL. |
| Counters in Redis, flushed periodically | Extra moving part; counts could be lost on crash; Redis is optional. |
| `SERIALIZABLE` isolation | Retries under contention instead of avoiding it. |
| Advisory lock per fingerprint | Same serialization, more code. |

## Consequences

- Throughput scales with batch size during spikes; latency per event grows by at most one batch.
- Merge aliases resolved to an existing issue are updated in fingerprint order, not issue order; a rare deadlock is possible and handled by the per-job fallback and queue retries.
- The concurrency test (8 parallel workers, 160 events of one fingerprint plus 40 redeliveries) must yield exactly one issue with `event_count = 160`.
