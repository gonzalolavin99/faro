# 0003. Queue semantics: at-least-once with leases, idempotent handlers and a dead-letter state

- Status: accepted
- Date: 2026-12-06
- Task: FA-08

## Context

Ingest must answer fast and never lose an accepted event, even if a worker crashes mid-job or the server restarts. faro ships two queue backends (Postgres by default, Redis streams optionally) that must behave the same.

## Decision

- **At-least-once delivery.** Exactly-once is impossible across a crash between "processed" and "acked"; instead every handler is idempotent (event processing dedupes on `(project_id, event_id)`, ADR 0002).
- **Leases.** `reserve()` gives a job a visibility timeout and increments `attempts` *at reservation*, so a crash counts as an attempt. When the lease expires the job is deliverable again.
- **Fencing.** Each delivery carries a lease token (`id:attempts`). `ack`, `nack` and `release` from an expired lease are ignored (`false` / `'stale'`), so a slow consumer cannot delete or reschedule a job another consumer now owns.
- **Retries.** `nack` reschedules with exponential backoff and full jitter (1 s base, 5 min cap) or an explicit `retryAfterMs` (e.g. a downstream 429).
- **Dead letters.** After `maxAttempts` (default 5) the job is kept with `dead_at` and `last_error`, visible via `listDead()` / `/admin/jobs` and revivable with `retryDead()`. Jobs that crash their consumer on every attempt are dead-lettered too (lease expired on the last attempt).
- **Graceful shutdown.** `release()` returns an unstarted job without spending an attempt.
- **Postgres implementation.** `FOR UPDATE SKIP LOCKED` in a single `UPDATE … FROM (SELECT …)` statement; all times from the database clock (`now()`), never the app's; `pg_notify` on enqueue and a dedicated `LISTEN` connection wake idle consumers, with polling as fallback if the listener connection drops. Acked jobs are deleted.
- **One contract suite** (`apps/server/test/queue/contract.ts`) runs against every implementation.

## Alternatives considered

| Option | Why not |
|---|---|
| Delete on reserve (at-most-once) | Loses events on crash. |
| pg-boss / BullMQ | Extra dependency and schema we do not control; BullMQ requires Redis, breaking the zero-infra default. |
| Advisory locks per job | Tied to a connection; harder to reason about with pools; no visibility timeout. |
| Status column state machine (`pending/running/done`) | Keeping done rows bloats the table; deleting on ack is simpler with leases. |

## Consequences

- Handlers must be idempotent; this is checked by the worker's concurrency/idempotency tests (FA-10).
- Each enqueue also issues a `NOTIFY`; ingest batches events into one enqueue per request.
- A long-running handler must finish within its lease (default 30 s) or risk duplicate processing.
