# faro — Build Plan

> Single source of truth for building `faro`, a self-hosted error tracker. Every backlog task (§13) references a section of this file.
> Status: **planning**. Nothing is implemented yet.

---

## 1. Vision

`faro` ("lighthouse") is a small, self-hostable **error tracking** service for Node and browser apps. An app installs the SDK; when something throws, faro captures the error with context, **groups** it with identical errors into an **issue**, de-minifies the stack trace with **source maps**, and tells you when something is **new, regressed or spiking**.

It is intentionally smaller than commercial tools: one Node service + PostgreSQL (+ optional Redis), runs on a laptop or a cheap VPS, no external services.

### Why it matters

- Small teams and side projects (e.g. TherapyHub, cauce) need error tracking without paying per event or sending health-adjacent data to third parties.
- The hard problems are real and testable: grouping (same bug, different line numbers/minified names), source-map resolution, ingest under load without losing events, and alert noise.

### Non-goals (v1)

- No performance tracing / APM, no session replay, no logs product.
- No multi-region, no billing.
- No AI features (no "AI explains your error").
- Not wire-compatible with any commercial SDK protocol; faro has its own documented event schema.

---

## 2. Concepts

| Term | Meaning |
|---|---|
| **Project** | An app sending errors. Has DSN-like ingest key(s) and settings. |
| **Event** | One captured error occurrence (exception + stack + context + breadcrumbs). |
| **Fingerprint** | Hash that decides which issue an event belongs to. |
| **Issue** | Group of events with the same fingerprint. Has status `unresolved` / `resolved` / `ignored`, first/last seen, counts. |
| **Release** | Version string of the app; source maps are uploaded per release. |
| **Regression** | A `resolved` issue receiving a new event in a release newer than the one it was resolved in. |
| **Spike** | Event rate for an issue above a threshold vs its baseline. |
| **Breadcrumb** | Short trail of what happened before the error (navigation, console, fetch, custom). |

---

## 3. Architecture

```
 app (Node / browser)
   └─ sdk-node | sdk-browser
        └─ HTTP POST /api/:projectId/events  (gzip JSON, ingest key header)
             ↓
   faro server (Fastify)
     ingest ── validate, size limits, rate limit, sampling ──► queue
                                                               │
     worker(s) ◄───────────────────────────────────────────────┘
       1. normalize frames
       2. resolve source maps (cache)
       3. compute fingerprint
       4. upsert issue + insert event (transaction)
       5. evaluate alert rules → webhook / email-to-file
     api ── issues, events, releases, projects, auth
     web ── React dashboard (served statically by the server)
             ↓
   PostgreSQL (events partitioned by day) · Redis (optional queue + rate limit)
```

### 3.1 Queue abstraction

`Queue` interface with two implementations:
- **Postgres queue** (default, zero extra infra): `jobs` table with `FOR UPDATE SKIP LOCKED`.
- **Redis streams** (optional, for higher throughput): consumer group, ack, pending-entry reclaim.

Both pass the same contract test suite (§11).

### 3.2 Stack

| Layer | Choice |
|---|---|
| Language | TypeScript strict |
| Monorepo | npm workspaces |
| Server | Fastify, Zod, Kysely, PostgreSQL 15+, optional Redis 7 (`ioredis`) |
| SDKs | `sdk-node`, `sdk-browser` (npm scope decided before release, see §14) (no runtime deps; browser bundle budget ≤ 8 kB gz) |
| Source maps | `source-map-js` (pure JS) |
| Web | React + Vite + TanStack Query + Recharts (or own SVG sparklines) |
| Tests | vitest, fast-check, Playwright, `autocannon` for load |
| CI | GitHub Actions with Postgres + Redis services |

### 3.3 Layout

```
faro/
├─ packages/
│  ├─ protocol/        # event schema (Zod) shared by SDKs and server, versioned
│  ├─ sdk-node/
│  ├─ sdk-browser/
│  └─ grouping/        # pure: frame normalization + fingerprint (zero deps)
├─ apps/
│  ├─ server/          # ingest, worker, api, migrations
│  ├─ web/             # dashboard
│  └─ demo/            # tiny Node + browser app that throws on purpose (for E2E and docs)
├─ bench/              # load tests
├─ e2e/
└─ docs/ PLAN.md, PROTOCOL.md, GROUPING.md, adr/
```

---

## 4. Event protocol (`packages/protocol`)

```ts
interface FaroEvent {
  v: 1;                               // protocol version
  eventId: string;                    // uuid v4 generated client-side (idempotency key)
  timestamp: string;                  // ISO, client clock
  platform: 'node' | 'browser';
  level: 'fatal' | 'error' | 'warning';
  release?: string; environment?: string;   // 'production' | 'staging' | …
  exception: {
    type: string; message: string;
    stack: Frame[];                   // parsed by SDK; raw string kept too
    rawStack?: string;
    cause?: FaroEvent['exception'];   // Error.cause chain, max depth 5
  };
  breadcrumbs?: Breadcrumb[];         // max 50, newest last
  context?: { runtime?: {...}; os?: {...}; browser?: {...}; url?: string; route?: string };
  user?: { id?: string };             // id only — no email/name/IP by design
  tags?: Record<string, string>;      // max 20, key ≤ 32, value ≤ 200
  extra?: Record<string, unknown>;    // max 16 kB serialized
  sdk: { name: string; version: string };
}
interface Frame { file?: string; function?: string; line?: number; column?: number; inApp?: boolean; module?: string }
```

Limits (reject or truncate, documented): whole event ≤ 200 kB uncompressed; message ≤ 8 kB; ≤ 100 frames (keep first 50 + last 50).

**Privacy by design:** SDK scrubs keys matching `password|token|secret|authorization|cookie|rut|email` in `extra`, tags, breadcrumbs data and URLs' query strings (configurable list). Server repeats the scrub. No IP stored.

`docs/PROTOCOL.md` documents everything above with examples.

---

## 5. SDKs

### 5.1 Shared behaviour

- `init({ dsn, release, environment, sampleRate, beforeSend, scrubKeys, maxBreadcrumbs })`.
- `captureException(err, { tags, extra })`, `captureMessage(msg, level)`, `addBreadcrumb(b)`, `setTag`, `setUser({ id })`.
- **Never crash the host app**: every SDK path in try/catch; failures logged once to console in debug mode.
- **Transport**: batched (max 10 events or 2 s), gzip when available, retry with exponential backoff + jitter on 429/5xx (respect `Retry-After`), bounded in-memory buffer (100 events, drop oldest, count drops), dedupe identical `eventId`.
- Stack parsing for V8 (`at fn (file:line:col)`), Firefox/Safari (`fn@file:line:col`) formats, including anonymous functions, `eval`, `async` frames, `new` constructors, Windows paths, `webpack://` and `file://` URLs.

### 5.2 Node

- Hooks: `process.on('uncaughtException')` (capture, flush with timeout, then preserve default exit behaviour), `unhandledRejection`.
- Optional Fastify/Express error handler helpers.
- `flush(timeoutMs)` for serverless/CLI.
- `inApp`: frames outside `node_modules` and not `node:` internals.

### 5.3 Browser

- Hooks: `window.onerror`, `unhandledrejection`.
- Automatic breadcrumbs: navigation (history API), clicks (element selector, not text), `console.error/warn`, `fetch`/XHR (method, URL without query, status, duration).
- Uses `navigator.sendBeacon` on page hide as a last-chance flush.
- Bundle ≤ 8 kB min+gzip (size-limit in CI).

---

## 6. Ingest

1. `POST /api/:projectId/events` with `X-Faro-Key`. Body: one event or an array (≤ 10). Gzip accepted.
2. Validate key → project (cached 60 s).
3. Size limits → `413`. Schema (Zod) → `400` with a short error list.
4. **Rate limit** per project (token bucket; Postgres table or Redis): over limit → `429` + `Retry-After`.
5. **Sampling** per project setting (server-side, deterministic on `eventId` hash so retries keep the same decision).
6. **Idempotency**: `eventId` unique per project (insert-or-ignore) — retries never duplicate.
7. Enqueue → `202 Accepted`. Target p99 < 20 ms for the HTTP part on the dev machine.

---

## 7. Processing worker

### 7.1 Frame normalization (`packages/grouping`)

- Strip query strings and cache-busting hashes from filenames (`app.3f9a1c.js` → `app.js`, `chunk-ABCD1234.js` → `chunk.js`).
- Normalize paths: absolute → project-relative (`/home/x/app/src/a.ts` → `src/a.ts`), Windows separators, `webpack:///./` prefixes.
- Drop line/column from the fingerprint input (they change between releases).
- Function names: strip anonymous markers, normalize `Object.<anonymous>`, `async ` prefix.

### 7.2 Source maps

- Upload: `POST /api/:projectId/releases/:release/sourcemaps` (multipart; artifact name = minified file URL path). Stored in Postgres `bytea` (v1) with size cap per release.
- Resolve each frame with `source-map-js` → original file, line, column, function name. LRU cache of parsed consumers (memory-bounded).
- Missing map → keep minified frame + flag `unresolved`, never fail the event.
- Re-processing: uploading maps for a release can trigger re-symbolication of that release's recent events (job).

### 7.3 Fingerprint (`docs/GROUPING.md`)

Priority order:
1. Custom fingerprint provided by SDK (`event.fingerprint: string[]`) → hash of it.
2. If there are **in-app frames**: hash of `exception.type` + top N (default 5) in-app frames as `module/file + function` (after source maps).
3. Else: hash of `exception.type` + normalized message (numbers, UUIDs, hex ids, emails, quoted strings replaced by placeholders: `User 123 not found` → `User <num> not found`).
4. Else: hash of `exception.type` + top 5 frames of any kind.

Store `fingerprintVersion` with each issue so the algorithm can evolve (new version ⇒ new groups only for new events; documented migration).

### 7.4 Issue upsert

In one transaction:
- `INSERT … ON CONFLICT (project_id, fingerprint) DO UPDATE SET last_seen, event_count = event_count + 1, …`
- Insert event into the day partition.
- Maintain hourly counters (`issue_counts_hourly(issue_id, hour, count)`) for charts and spikes.
- If issue was `resolved` and the event's release is newer than `resolved_in_release` (semver compare, fallback: any different release + later time) → set `unresolved`, mark **regression**.
- If issue is `ignored` with "until N events/until date", re-open when the condition is met.

Concurrency: many workers may hit the same fingerprint — the upsert must be race-free (test with parallel workers).

### 7.5 Alerts

Rules per project: `new_issue`, `regression`, `spike (≥ X events in Y minutes and ≥ Z× the 24h hourly average)`. Actions: **webhook** (POST JSON, HMAC signature header, retries) and **file sink** (writes JSON lines to a local file — handy for tests and offline demos). Throttle: same rule + issue at most once per configurable window.

---

## 8. Storage (PostgreSQL)

```
users(id, email, name, password_hash, created_at)
projects(id, slug, name, settings jsonb, created_at)
project_keys(id, project_id, key_hash, label, revoked_at)
project_members(project_id, user_id, role ('owner'|'member'))
releases(id, project_id, version, created_at)
sourcemaps(id, release_id, artifact_name, content bytea, size, uploaded_at)
issues(id, project_id, fingerprint, fingerprint_version, type, title, culprit,
       status, first_seen, last_seen, event_count, first_release, last_release,
       resolved_in_release, ignored_until jsonb, assignee_id)
events(id, project_id, issue_id, event_id uuid, received_at, occurred_at, release, environment,
       level, payload jsonb)  PARTITION BY RANGE (received_at)  -- daily partitions
issue_counts_hourly(issue_id, hour timestamptz, count int, PRIMARY KEY(issue_id, hour))
alert_rules(id, project_id, kind, config jsonb, actions jsonb, enabled)
alert_firings(id, rule_id, issue_id, fired_at, delivery_status)
jobs(id, kind, payload jsonb, run_after, attempts, locked_at, last_error)   -- PG queue
```

- Partition maintenance job: create tomorrow's partition; drop partitions older than retention (project setting, default 30 days).
- Indexes: `events(issue_id, received_at desc)`, `issues(project_id, status, last_seen desc)`, unique `events(project_id, event_id)` (per partition + check on insert — document the approach since unique indexes on partitioned tables must include the partition key; e.g. a separate `event_ids` dedupe table with TTL).

---

## 9. API and dashboard

API (session auth for the dashboard; ingest key only for ingest/sourcemaps):

| Path | Notes |
|---|---|
| `/auth/*` | login/logout/me |
| `/projects`, `/projects/:id/keys`, `/projects/:id/settings`, `/projects/:id/alert-rules` | management |
| `/projects/:id/issues?status&release&env&q&sort&cursor` | cursor pagination |
| `/issues/:id`, `/issues/:id/events?cursor`, `/issues/:id/counts?range` | detail |
| `/issues/:id/status` | resolve (optionally "in next release"), ignore (until N / until date), reopen |
| `/issues/merge` | merge issues (moves fingerprint alias) |
| `/projects/:id/releases` | list, with new/regressed counts |

Dashboard screens: issues list (status tabs, search, sparkline per issue, counts) · issue detail (title, culprit, de-minified stack with code context if available, toggle raw/minified, breadcrumbs timeline, tags distribution, events list, first/last release) · releases · alert rules · project settings & keys · source maps per release.

---

## 10. Security

- Ingest keys stored hashed; constant-time compare.
- CORS for ingest: allowed origins per project.
- All dashboard routes require session + membership.
- Webhook HMAC signatures.
- Scrubbing on both SDK and server (§4).
- No stack/source content ever executed or rendered as HTML (escape everything; test with malicious payloads in messages).

---

## 11. Testing and quality bar

| Area | Tests |
|---|---|
| Stack parsing | Corpus of real-format (synthetic) stacks from V8, Firefox, Safari; each with expected frames. |
| Grouping | `test/grouping-corpus/`: ≥ 60 synthetic error cases labelled with their expected group; assertions: same-group pairs share a fingerprint, different-group pairs do not. Report precision/recall in test output. |
| Source maps | Build a fixture app with esbuild (minified + maps) in the test setup, throw known errors, assert resolved file/line/function. |
| Queue | One contract suite run against the PG queue and the Redis queue: at-least-once delivery, no loss on worker crash (kill mid-job → job re-delivered), visibility timeout. |
| Concurrency | N parallel workers inserting events with the same fingerprint → exactly one issue, exact `event_count`. |
| Ingest | Limits, schema errors, rate limit with `Retry-After`, idempotency (same `eventId` twice → 1 event), sampling determinism. |
| SDKs | Unit (jsdom for browser), transport retry/backoff with fake timers, never-throws property test (fast-check random inputs to `captureException`). Bundle size budget. |
| Load | `bench/`: autocannon at a target rate (e.g. 1 000 events/s for 60 s on 4 cores) → zero lost events (count in DB = accepted count), p99 ingest latency reported. Numbers documented in README. |
| E2E | Playwright: start server + demo app → trigger browser error → issue appears with de-minified stack → resolve → trigger in newer release → regression badge + webhook file sink entry. |

Definition of done v1: all above green in CI (load test can run as a separate nightly/manual workflow), docs complete, `docker compose` optional but a native Postgres path documented.

---

## 12. Milestones

| # | Milestone |
|---|---|
| M0 | Scaffold monorepo, CI with Postgres + Redis |
| M1 | Protocol + grouping package (pure) with corpus |
| M2 | Server ingest + PG queue + worker + storage (no source maps) |
| M3 | Node SDK + demo app; first end-to-end event |
| M4 | Browser SDK + source maps |
| M5 | Dashboard |
| M6 | Alerts, regressions, spikes, retention |
| M7 | Redis queue, load test, hardening, docs |

---

## 13. Backlog (ready for the agent factory)

One task = one PR titled `FA-xx: …`, tests included, CI green, dependencies merged first.

| ID | Task | Depends | Acceptance criteria |
|---|---|---|---|
| FA-01 | Monorepo scaffold, TS strict, lint, vitest, CI with PG + Redis services | — | Scripts pass in CI |
| FA-02 | `protocol`: Zod schema v1, limits, types, PROTOCOL.md | FA-01 | Valid/invalid fixture tests |
| FA-03 | `grouping`: stack parsers (V8, Firefox/Safari) + corpus | FA-02 | Parser corpus passes |
| FA-04 | `grouping`: frame normalization + message normalization | FA-03 | Unit tests per rule |
| FA-05 | `grouping`: fingerprint algorithm v1 + grouping corpus (≥ 60 cases) + GROUPING.md | FA-04 | Precision/recall 100 % on corpus |
| FA-06 | Server scaffold: Fastify, config, migrations, health, test DB harness | FA-01 | Migrate up/down tests |
| FA-07 | Schema: projects, keys, issues, events (partitioned), counts, jobs, dedupe | FA-06 | Partition creation test |
| FA-08 | Queue interface + PG implementation + contract suite | FA-06 | Crash/redelivery test |
| FA-09 | Ingest endpoint: auth, limits, validation, idempotency, sampling, rate limit | FA-07, FA-08 | All ingest tests in §11 |
| FA-10 | Worker: normalize → fingerprint → upsert issue + event + hourly counts | FA-05, FA-09 | Concurrency test |
| FA-11 | Node SDK: init, capture, hooks, transport, flush, scrubbing | FA-02 | Never-throws property, retry tests |
| FA-12 | Demo app (Node) + first E2E (event → issue in DB) | FA-10, FA-11 | Green |
| FA-13 | Browser SDK + breadcrumbs + size budget | FA-11 | jsdom tests, ≤ 8 kB gz |
| FA-14 | Releases + source map upload + resolution + cache | FA-10 | esbuild fixture test |
| FA-15 | Auth (users, sessions), projects, members, keys API | FA-07 | Permission tests |
| FA-16 | Issues API: list/filter/cursor, detail, events, counts, status changes, merge | FA-15 | API tests |
| FA-17 | Dashboard scaffold + issues list | FA-16 | — |
| FA-18 | Issue detail screen (stack, breadcrumbs, tags, events) | FA-17 | XSS payload test |
| FA-19 | Regressions + ignore conditions | FA-10, FA-14 | Tests per transition |
| FA-20 | Alert rules + webhook (HMAC) + file sink + throttling + spike detection | FA-19 | Tests with fake clock |
| FA-21 | Retention + partition maintenance job | FA-07 | Drops old partitions in test |
| FA-22 | Redis queue implementation passing the contract suite | FA-08 | Same suite green |
| FA-23 | Releases + alert rules + settings screens | FA-17 | — |
| FA-24 | Full Playwright E2E (§11) | FA-18, FA-20 | Green in CI |
| FA-25 | Load test + README numbers + hardening fixes | FA-22 | Zero lost events at target rate |

### Later ideas

- Plug faro into `cauce` and `speech-therapy-hub` (local/dev) as real dogfooding.
- Code context: show surrounding source lines from source maps' `sourcesContent`.
- Issue ownership rules by path.
- OpenTelemetry exception ingestion adapter.

---

## 14. Risks

| Risk | Mitigation |
|---|---|
| Over-grouping or under-grouping | Corpus with explicit expectations; fingerprint versioning; merge tool. |
| Personal data in events | Scrub on both sides; user id only; documented; no real data in fixtures. |
| Partitioned unique constraints | Dedupe table design decided in an ADR during FA-07. |
| Source map memory blow-up | Size caps per release + LRU by bytes. |
| Name clash: Grafana already ships a frontend observability SDK called "Faro" (`@grafana/faro-*`) | Never publish under a `faro` npm name that could be confused with it; use scope `@gonzalolavin99/faro-*` or rename the project before the first release. |
