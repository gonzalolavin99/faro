# 0002. Deduplicate events with a separate table; partition events by day without a default partition

- Status: accepted
- Date: 2026-12-06
- Task: FA-07

## Context

SDKs retry, and the queue delivers at least once, so the same `eventId` can reach the worker several times. Each `(project_id, event_id)` must be stored once.

`events` is partitioned by day on `received_at` so retention is a cheap `DROP TABLE` per day. PostgreSQL requires every unique index on a partitioned table to include the partition key, so `UNIQUE (project_id, event_id)` cannot exist on `events`: a retry received on another day (or a millisecond later) would not conflict.

## Decision

1. **`event_dedupe(project_id, event_id, received_at)` with `PRIMARY KEY (project_id, event_id)`**, not partitioned. The worker inserts into it with `ON CONFLICT DO NOTHING` **in the same transaction** as the issue upsert and the event insert. No row inserted ⇒ duplicate ⇒ ack and stop. The table is pruned by `received_at` with the same retention as `events` (FA-21).
2. **Partition key is `received_at` (server clock)**, never the client's `occurred_at`: clients have wrong clocks, and a skewed timestamp must not land in a dropped or missing partition.
3. **No DEFAULT partition.** Partitions for today and the next 3 days are created at boot and by the daily maintenance job (`ensureEventPartitions`, idempotent, advisory-locked). An insert without a partition fails loudly and the job is retried, instead of rows piling up in a default partition that would later block creating the real partition.
4. bigint ids are returned as strings by `pg` (no precision loss) and are opaque to the API.

## Alternatives considered

| Option | Why not |
|---|---|
| Unique index `(project_id, event_id, received_at)` | Does not detect retries: `received_at` differs per delivery. |
| Dedupe at ingest (HTTP path) | Adds a write to the hot path (p99 < 20 ms target) and does not cover queue redeliveries. |
| Redis `SET NX` with TTL | Not available in the zero-infra setup, and not transactional with the event insert. |
| Partition by `occurred_at` | Client clock skew. |
| DEFAULT partition as a safety net | Rows in it block creating the matching partition later; failures should be visible. |

## Consequences

- One extra small-row insert per event (primary-key index only).
- `event_dedupe` grows with event volume × retention; it holds 3 small columns, far smaller than `events`.
- Partition maintenance is a correctness requirement: the worker must call `ensureEventPartitions` before processing when the cached day changes (FA-10), and boot creates partitions ahead.
