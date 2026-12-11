# faro — Build Plan

> Single source of truth for building `faro`, a self-hosted error tracker. Every backlog task (§14) references a section of this file.
> Status: **in progress** — see the backlog table for what is done. Plan revision **r2** (2026-12), see §16 for what changed and why.

---

## 1. Vision

`faro` ("lighthouse") is a small, self-hostable **error tracking** service for Node and browser apps. An app installs the SDK; when something throws, faro captures the error with context, **groups** it with identical errors into an **issue**, de-minifies the stack trace with **source maps**, and tells you when something is **new, regressed or spiking**.

It is intentionally smaller than commercial tools: one Node service + PostgreSQL (+ optional Redis), runs on a laptop or a cheap VPS, no external services.

### Why it matters

- Small teams and side projects (e.g. TherapyHub, cauce) need error tracking without paying per event or sending health-adjacent data to third parties.
- The hard problems are real and testable: grouping (same bug, different line numbers/minified names), source-map resolution, ingest under load without losing events, and alert noise.

### Success metrics (v1)

| Metric | Target |
|---|---|
| Time from `git clone` to first event visible in the dashboard | ≤ 10 min following the README |
| Ingest HTTP latency (p99, dev machine, 1 000 ev/s) | < 20 ms |
| Events lost at target load | 0 (accepted count = stored count) |
| Grouping corpus precision / recall | 100 % / 100 % |
| Browser SDK size (min + gzip) | ≤ 8 kB |
| SDK-caused crashes in host apps | 0 (property-tested) |

### Non-goals (v1)

- No performance tracing / APM, no session replay, no logs product.
- No multi-region, no billing, no multi-tenant SaaS (one instance = one organization).
- No AI features (no "AI explains your error").
- Not wire-compatible with any commercial SDK protocol; faro has its own documented event schema.

---

## 2. Concepts

| Term | Meaning |
|---|---|
| **Project** | An app sending errors. Has public ingest keys, secret API tokens and settings. |
| **Ingest key** | *Public* key embedded in the app (browser bundles are public). Can only send events. Protected by allowed origins + rate limits, not by secrecy. |
| **API token** | *Secret*, scoped token (`releases:write`, `sourcemaps:write`, `project:read`) used by CI and the CLI. Never shipped to clients. |
| **Event** | One captured error occurrence (exception or message + stack + context + breadcrumbs). |
| **Fingerprint** | Hash that decides which issue an event belongs to. |
| **Issue** | Group of events with the same fingerprint (or merged fingerprints). Status `unresolved` / `resolved` / `ignored`, first/last seen, counts. |
| **Release** | Version string of the app; source maps are uploaded per release. Ordered by semver when both parse, otherwise by first-seen time. |
| **Regression** | A `resolved` issue receiving a new event after its resolution; for "resolve in next release", only from a release newer than the recorded one (ADR 0006). |
| **Spike** | Event rate for an issue above a threshold vs its baseline. |
| **Breadcrumb** | Short trail of what happened before the error (navigation, console, fetch, custom). |

---

## 3. Architecture

```
 app (Node / browser)
   └─ sdk-node | sdk-browser
        └─ HTTP POST /api/:projectId/events  (gzip JSON, X-Faro-Key: public ingest key)
             ↓
   faro server (Fastify) — one process, roles enabled by config: ingest | worker | api | web
     ingest ── auth, CORS, size limits, rate limit, sampling ──► queue
                                                               │
     worker(s) ◄───────────────────────────────────────────────┘
       1. dedupe (project_id, event_id)
       2. normalize frames
       3. resolve source maps (cache)
       4. compute fingerprint
       5. upsert issue + insert event + counters (one transaction)
       6. evaluate alert rules → outbox → webhook / file sink
     api ── issues, events, releases, projects, auth, tokens
     web ── React dashboard (static files served by the server)
             ↓
   PostgreSQL (events partitioned by day) · Redis (optional: queue + shared rate limit)

 faro-cli (CI) ── POST sourcemaps / releases with a secret API token
```

All roles run in one process by default (`FARO_ROLES=ingest,worker,api,web`). In production you can run several worker processes or split ingest from workers without code changes.

### 3.1 Queue abstraction

`Queue` interface (`enqueue`, `reserve(max, visibilityTimeout)`, `ack`, `nack(error, retryAfter)`, `release`, `stats`, `listDead`, `retryDead`, `waitForWork`) with lease tokens so stale acks are ignored (ADR 0003), with two implementations:
- **Postgres queue** (default, zero extra infra): `jobs` table with `FOR UPDATE SKIP LOCKED`, `LISTEN/NOTIFY` to wake idle workers, visibility timeout via `locked_until`.
- **Redis streams** (optional, for higher throughput): consumer group, ack, pending-entry reclaim (`XAUTOCLAIM`).

Delivery is **at-least-once**; correctness comes from idempotent processing (dedupe on `(project_id, event_id)`, §7.4). Jobs exceeding `maxAttempts` (default 5) go to a dead-letter state visible in the API.

Both pass the same contract test suite (§12).

### 3.2 Stack

| Layer | Choice |
|---|---|
| Runtime | Node.js **≥ 22** (22 maintenance LTS, 24 active LTS; CI tests both). Node 20 is EOL. |
| Language | TypeScript strict (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), ESM only |
| Monorepo | npm workspaces; internal packages are `private` and named `@faro/*` |
| Build | `tsc` project references for libraries; `tsup` only for publishable SDK bundles; Vite for the dashboard |
| Lint / format | ESLint (flat config, `typescript-eslint` type-aware rules incl. `no-floating-promises`) + Prettier |
| Server | Fastify, Zod, Kysely, PostgreSQL 15+, optional Redis 7+ (`ioredis`), `pino` logs |
| Passwords | `node:crypto` `scrypt` (no native deps) |
| SDKs | `sdk-node`, `sdk-browser` (no runtime deps; browser bundle budget ≤ 8 kB gz); published as `@gonzalolavin99/faro-*` (§15). SDKs import `@faro/protocol/sdk`, a Zod-free entry; internal packages are bundled into the published SDKs at release time |
| Source maps | `source-map-js` (pure JS) |
| Web | React + Vite + TanStack Query + own SVG sparklines (no chart lib) |
| Tests | vitest, fast-check, Playwright, `autocannon` for load |
| CI | GitHub Actions with Postgres + Redis services; Dependabot; CodeQL |
| Releases | Changesets (SDK packages only), npm provenance |

### 3.3 Layout

```
faro/
├─ packages/
│  ├─ protocol/        # event schema (Zod) shared by SDKs and server, versioned
│  ├─ grouping/        # pure: stack parsing, frame/message normalization, fingerprint (zero runtime deps)
│  ├─ sdk-core/        # shared SDK internals: scope, transport, scrubbing, stack parsing re-export (private, bundled into SDKs)
│  ├─ sdk-node/
│  ├─ sdk-browser/
│  └─ cli/             # faro-cli: upload source maps, create releases
├─ apps/
│  ├─ server/          # ingest, worker, api, migrations
│  ├─ web/             # dashboard
│  └─ demo/            # tiny Node + browser app that throws on purpose (for E2E and docs)
├─ bench/              # load tests
├─ e2e/
└─ docs/ PLAN.md, PROTOCOL.md, GROUPING.md, OPERATIONS.md, adr/
```

> `packages/grouping` hosts the stack parsers too: the server must parse `rawStack` when an SDK (or a future third-party client) sends no parsed frames, and SDKs must parse identically. One implementation, one corpus.

### 3.4 Architecture decisions (ADRs)

Recorded in `docs/adr/NNNN-title.md` (template in `docs/adr/0000-template.md`). Required ADRs, each written in the task that first needs it:

| ADR | Decision | Task |
|---|---|---|
| 0001 | Monorepo, ESM-only, TypeScript strict, Node ≥ 22 | FA-01 |
| 0002 | Event dedupe on partitioned tables (separate `event_dedupe` table) | FA-07 |
| 0003 | Queue semantics: at-least-once + idempotent worker, dead-letter | FA-08 |
| 0004 | Key model: public ingest keys vs secret scoped API tokens | FA-09 |
| 0005 | Hot-row mitigation for counters (in-batch aggregation) | FA-10 |
| 0006 | Release ordering (semver, then first-seen) | FA-19 |

---

## 4. Event protocol (`packages/protocol`)

```ts
interface FaroEvent {
  v: 1;                               // protocol version
  eventId: string;                    // uuid v4 generated client-side (idempotency key)
  timestamp: string;                  // ISO 8601, client clock (server also stores received_at)
  platform: 'node' | 'browser';
  level: 'fatal' | 'error' | 'warning' | 'info';
  release?: string; environment?: string;   // 'production' | 'staging' | …
  exception?: ExceptionInfo;          // exactly one of exception / message is required
  message?: string;                   // captureMessage()
  fingerprint?: string[];             // custom grouping override (§7.3), max 10 items × 200 chars
  breadcrumbs?: Breadcrumb[];         // max 50, newest last
  context?: { runtime?: {...}; os?: {...}; browser?: {...}; url?: string; route?: string };
  user?: { id?: string };             // id only — no email/name/IP by design
  tags?: Record<string, string>;      // max 20, key ≤ 32 [a-zA-Z0-9_.:-], value ≤ 200
  extra?: Record<string, unknown>;    // max 16 kB serialized
  sdk: { name: string; version: string };
}
interface ExceptionInfo {
  type: string; message: string;
  stack: Frame[];                     // parsed by SDK (may be empty); raw string kept too
  rawStack?: string;                  // server parses it if `stack` is empty
  cause?: ExceptionInfo;              // Error.cause chain, max depth 5
}
interface Frame { file?: string; function?: string; line?: number; column?: number; inApp?: boolean; module?: string }
interface Breadcrumb { timestamp: string; category: 'navigation' | 'click' | 'console' | 'http' | 'custom'; level?: Level; message?: string; data?: Record<string, string | number | boolean | null> }
```

Limits (documented, enforced by the schema and by the ingest middleware):

| What | Limit | Over limit |
|---|---|---|
| Request body (compressed) | 1 MB | `413` |
| Single event (uncompressed JSON) | 200 kB | `413` |
| Events per request | 10 | `400` |
| `message` / `exception.message` | 8 kB | truncated + `…` |
| Frames | 100 | keep first 50 + last 50 |
| Breadcrumbs | 50 | keep newest 50 |
| `cause` depth | 5 | deeper causes dropped |

Truncation is done by `protocol.normalizeEvent()` (pure, shared by SDKs and server) so both sides agree.

**Compatibility rule:** within `v: 1` only additive, optional fields. The server accepts and ignores unknown fields (logged at debug). A breaking change means `v: 2` and the server supports `v - 1` for one minor release.

**Privacy by design:** SDK scrubs keys matching `password|passwd|token|secret|authorization|cookie|session|api[_-]?key|rut|email` (case-insensitive, configurable list) in `extra`, tags, breadcrumb data and URLs' query strings; values that *look like* emails or bearer tokens are masked too. Server repeats the scrub with the same function (`protocol.scrub()`). No IP stored; `X-Forwarded-For` is never persisted.

`docs/PROTOCOL.md` documents everything above with examples.

---

## 5. SDKs

### 5.1 Shared behaviour (`packages/sdk-core`)

- `init({ dsn, release, environment, sampleRate, beforeSend, scrubKeys, maxBreadcrumbs, debug })`. `dsn` = `https://<ingestKey>@host/<projectId>`.
- `captureException(err, { tags, extra, fingerprint })`, `captureMessage(msg, level)`, `addBreadcrumb(b)`, `setTag`, `setUser({ id })`.
- Non-`Error` throwables (strings, objects, `null`) are captured with a synthetic type (`NonError`) and a safe, bounded `String()` / JSON preview.
- **Never crash the host app**: every SDK path in try/catch; failures logged once to console in debug mode.
- **Transport**: batched (max 10 events or 2 s), gzip when available (`CompressionStream` in browsers), retry with exponential backoff + jitter on 429/5xx/network errors (respect `Retry-After`), bounded in-memory buffer (100 events, drop oldest, count drops and report them in the next batch header `X-Faro-Dropped`), dedupe identical `eventId`.
- **Client-side rate guard**: identical fingerprint-ish errors (same type + message + top frame) more than 10× in 10 s are collapsed (counted, not sent) to protect both the app and the server from error loops.
- Stack parsing comes from `packages/grouping` (V8 `at fn (file:line:col)`, Firefox/Safari `fn@file:line:col`, anonymous functions, `eval`, `async` frames, `new` constructors, Windows paths, `webpack://` and `file://` URLs).

### 5.2 Node

- Hooks: `process.on('uncaughtException')` (capture, flush with timeout, then preserve default exit behaviour: exit code 1 unless the app has other listeners), `unhandledRejection` (respects `--unhandled-rejections` mode).
- Optional Fastify/Express error handler helpers.
- `flush(timeoutMs)` / `close(timeoutMs)` for serverless/CLI.
- `inApp`: frames outside `node_modules` and not `node:` internals.

### 5.3 Browser

- Hooks: `window.onerror` / `error` event, `unhandledrejection`.
- Automatic breadcrumbs: navigation (history API), clicks (element selector, not text), `console.error/warn`, `fetch`/XHR (method, URL without query, status, duration). Requests to the faro DSN itself are never instrumented (no recursion).
- Uses `fetch(..., { keepalive: true })` / `navigator.sendBeacon` on `visibilitychange → hidden` as a last-chance flush.
- Bundle ≤ 8 kB min+gzip (`size-limit` in CI), ESM + IIFE builds, `sideEffects: false`.

### 5.4 CLI (`packages/cli`)

`faro-cli releases new <version>` · `faro-cli sourcemaps upload --release <v> --url-prefix '~/assets' [--dry-run] [--strict] ./dist` · reads `FARO_URL`, `FARO_PROJECT`, `FARO_TOKEN` (secret API token; a public key is refused). Pairs each `.js` with its map through `sourceMappingURL` (inline maps included) and reports `.js` without maps and orphan `.map` files (`--strict` fails on them). Zero dependencies; gzip uploads with retries; exit codes 0/1/2.

---

## 6. Ingest

1. `POST /api/:projectId/events` with `X-Faro-Key` (or `?key=` for `sendBeacon`, which cannot set headers). Body: one event or an array (≤ 10). `Content-Encoding: gzip` accepted.
2. CORS: preflight answered from the project's allowed origins (`*` allowed only if explicitly configured).
3. Validate key → project (in-process cache, 60 s TTL; revocation takes effect within the TTL — documented).
4. Size limits → `413`. Schema (Zod): invalid events of a batch are reported in `rejected` while valid ones are accepted; no valid event → `400` with a short error list. `protocol.normalizeEvent()` + `protocol.scrub()`.
5. **Rate limit** per project: in-process token bucket by default (single node); Redis token bucket when Redis is configured (multi-node). Never a Postgres write per request. Over limit → `429` + `Retry-After`.
6. **Sampling** per project setting (server-side, deterministic on `eventId` hash so retries keep the same decision). Sampled-out events still answer `202` and are counted (`ingest_sampled_total`).
7. Enqueue (batch insert for PG queue) → `202 Accepted` with `{ accepted: [eventId…] }`. Target p99 < 20 ms for the HTTP part on the dev machine.

**Idempotency** is enforced in the worker (§7.4), not in the HTTP path, so it works identically with both queues and adds no latency to ingest. Retries of an already-stored event are a no-op.

**Backpressure:** if the queue depth exceeds `FARO_QUEUE_MAX_DEPTH`, ingest answers `503` + `Retry-After` instead of letting the database grow unbounded. SDKs already retry.

---

## 7. Processing worker

### 7.1 Frame normalization (`packages/grouping`)

- Strip query strings and cache-busting hashes from filenames (`app.3f9a1c.js` → `app.js`, `chunk-ABCD1234.js` → `chunk.js`).
- Normalize paths: absolute → project-relative (`/home/x/app/src/a.ts` → `src/a.ts`), Windows separators, `webpack:///./` prefixes, `file://` URLs, origin removed from browser URLs.
- Drop line/column from the fingerprint input (they change between releases).
- Function names: strip anonymous markers, normalize `Object.<anonymous>`, `async ` prefix, `new ` prefix, `Module.` / `exports.` receivers.

### 7.2 Source maps

- Upload: `PUT /api/v1/projects/:projectId/releases/:release/sourcemaps?name=~/assets/app.js` with a **secret API token** (scope `sourcemaps:write`) — never with the public ingest key. One request per map, raw body (optionally gzip), idempotent replace: no multipart dependency and a retry-friendly CLI. Artifact name = minified file URL path (`~/assets/app.js`) or full URL. Stored in Postgres `bytea` (v1) with a size cap per release (default 50 MB) and per file (default 20 MB).
- Resolve each frame with `source-map-js` → original file, line, column; the function name comes from the caller's call site (the name of the identifier called there), falling back to the minified name. LRU cache of parsed consumers bounded by **bytes** (default 256 MB, estimated at 3× the map size); missing maps are cached negatively for 60 s.
- Missing map → keep minified frame + flag `unresolved`, never fail the event.
- Re-processing: uploading maps for a release enqueues re-symbolication of that release's recent events (last 24 h). Re-symbolication does **not** move events between issues (fingerprint is fixed at first processing) — documented trade-off.

### 7.3 Fingerprint (`docs/GROUPING.md`)

Priority order:
1. Custom fingerprint provided by SDK (`event.fingerprint: string[]`) → hash of it. The token `{{ default }}` expands to the default fingerprint.
2. If there are **in-app frames**: hash of `exception.type` + top N (default 5) in-app frames as `module/file + function` (after source maps).
3. Else: hash of `exception.type` + normalized message (numbers, UUIDs, hex ids, emails, IPs, URLs' dynamic segments, quoted strings replaced by placeholders: `User 123 not found` → `User <num> not found`).
4. Else: hash of `exception.type` + top 5 frames of any kind.

Message-only events (`captureMessage`) use rule 1 or the normalized message.

The hash is SHA-256 (hex, first 32 chars) of a canonical, versioned string (`v1|type|frame|frame…`) so the input is human-debuggable: the canonical string is stored on the issue (`fingerprint_input`).

Store `fingerprintVersion` with each issue so the algorithm can evolve (new version ⇒ new groups only for new events; documented migration).

### 7.4 Issue upsert

In one transaction:
- `INSERT INTO event_dedupe (project_id, event_id) … ON CONFLICT DO NOTHING` — if nothing was inserted the event is a duplicate: ack and stop.
- Resolve fingerprint → issue through `issue_fingerprints` (supports merged issues).
- `INSERT … ON CONFLICT (project_id, fingerprint) DO UPDATE SET last_seen, event_count = event_count + 1, …`
- Insert event into the day partition.
- Maintain hourly counters (`issue_counts_hourly(issue_id, hour, count)`) for charts and spikes, and top tag values (`issue_tag_values`).
- If issue was `resolved` and the event arrived after the resolution (and, with `resolved_in_release`, comes from a newer release; ordering per §2 / ADR 0006) → set `unresolved`, mark **regression**.
- If issue is `ignored` with "until N events" (absolute `event_count`) or "until date", re-open when the first condition is met. Times come from the events (receive/occurred), never the wall clock.
- Write alert candidates to `alert_outbox` in the same transaction (transactional outbox: no alert is lost or sent for a rolled-back event).

Concurrency: many workers may hit the same fingerprint — the upsert must be race-free (test with parallel workers). To limit hot-row contention during spikes the worker **aggregates per batch** (same issue in one batch → one `UPDATE … + n`). Lock ordering is by `issue_id` to avoid deadlocks.

### 7.5 Alerts

Rules per project: `new_issue`, `regression`, `spike (≥ X events in Y minutes and ≥ Z× the usual rate, from the 24 h before the window)`. Filters: environment, level. Actions: **webhook** (POST JSON, `X-Faro-Signature: t=<ts>,v1=<hmac-sha256>` with timestamp to prevent replay, retries with backoff, 10 s timeout, SSRF guard: private IP ranges blocked unless allowed by config) and **file sink** (writes JSON lines to a local file — handy for tests and offline demos). Throttle: same rule + issue at most once per configurable window (one atomic upsert in `alert_throttle`). A sender loop in the worker role drains `alert_outbox` with `SKIP LOCKED` (at-least-once; receivers dedupe on `x-faro-delivery`). File sinks only write inside the operator's `FARO_ALERT_FILE_DIR`. Rules and deliveries are owner-only API (`docs/API.md` § Alerts); the screen is FA-23.

---

## 8. Storage (PostgreSQL)

```
users(id, email, name, password_hash, is_admin, created_at)
sessions(id_hash, user_id, created_at, expires_at, last_seen_at)
projects(id, slug, name, settings jsonb, created_at)
project_keys(id, project_id, public_key, label, created_at, revoked_at)            -- public ingest keys
api_tokens(id, project_id, token_hash, scopes text[], label, created_at, last_used_at, revoked_at)
project_members(project_id, user_id, role ('owner'|'member'))
releases(id, project_id, version, created_at)                                      -- created_at = first seen
sourcemaps(id, release_id, artifact_name, content bytea, size, uploaded_at)
issues(id, project_id, fingerprint, fingerprint_version, fingerprint_input, type, title, culprit,
       level, status, first_seen, last_seen, event_count, first_release, last_release,
       resolved_in_release, ignored_until jsonb, assignee_id)
issue_fingerprints(project_id, fingerprint, issue_id, PRIMARY KEY(project_id, fingerprint))  -- merge aliases
events(id, project_id, issue_id, event_id uuid, received_at, occurred_at, release, environment,
       level, payload jsonb)  PARTITION BY RANGE (received_at)  -- daily partitions
event_dedupe(project_id, event_id uuid, received_at, PRIMARY KEY(project_id, event_id))  -- TTL = retention
issue_counts_hourly(issue_id, hour timestamptz, count int, PRIMARY KEY(issue_id, hour))
issue_tag_values(issue_id, key, value, count, last_seen, PRIMARY KEY(issue_id, key, value))
alert_rules(id, project_id, kind, config jsonb, actions jsonb, enabled)
alert_outbox(id, rule_id, issue_id, payload jsonb, created_at, attempts, next_attempt_at, delivered_at, last_error)
jobs(id, queue, kind, payload jsonb, run_after, attempts, max_attempts, locked_until, locked_by, last_error, dead_at)  -- PG queue
audit_log(id, user_id, action, target, created_at)                                      -- resolve/ignore/merge/key changes
```

- Partitions are keyed on server `received_at` (UTC days), with no DEFAULT partition (ADR 0002); boot and the maintenance job create today + the next 3 days.
- Partition maintenance job: create the next 3 days' partitions ahead; drop partitions older than retention (project setting, default 30 days, global max). Also prunes `event_dedupe`, `issue_counts_hourly`, delivered `alert_outbox` and finished `jobs`.
- Indexes: `events(issue_id, received_at desc)`, `issues(project_id, status, last_seen desc, id desc)` (keyset pagination), `issues USING gin (title gin_trgm_ops)` for search, `jobs(queue, run_after) WHERE dead_at IS NULL`.
- Migrations: forward-only in production (down migrations exist for tests/dev only); every migration must be safe to run while the previous version is serving (expand → migrate → contract).

---

## 9. API and dashboard

API (session cookie for the dashboard; public ingest key only for ingest; secret API token for CLI/CI). JSON errors follow one shape: `{ error: { code, message, details? } }`. API is versioned under `/api/v1/` (ingest path stays `/api/:projectId/events` for SDK simplicity).

| Path | Notes |
|---|---|
| `/auth/*` | login/logout/me; first-run setup creates the admin when no user exists |
| `/projects`, `/projects/:id/keys`, `/projects/:id/tokens`, `/projects/:id/settings`, `/projects/:id/alert-rules` | management |
| `/projects/:id/issues?status&release&env&level&q&sort&cursor` | cursor pagination (opaque, keyset on `(last_seen, id)`) |
| `/issues/:id`, `/issues/:id/events?cursor`, `/issues/:id/counts?range`, `/issues/:id/tags` | detail |
| `/issues/:id/status` | resolve (optionally "in next release"), ignore (until N / until date), reopen |
| `/issues/merge` | merge issues (moves fingerprint aliases in `issue_fingerprints`) |
| `/projects/:id/releases` | list, with new/regressed counts |
| `/admin/jobs?state=dead` | dead-letter inspection + retry |
| `/healthz`, `/readyz`, `/metrics` | liveness, readiness (DB + queue), Prometheus text format |

An OpenAPI document is generated from the Zod route schemas and published in `docs/`.

Dashboard screens: issues list (status tabs, search, sparkline per issue, counts) · issue detail (title, culprit, de-minified stack with code context if available, toggle raw/minified, breadcrumbs timeline, tags distribution, events list, first/last release) · releases · alert rules · project settings, keys & tokens · source maps per release · first-run setup / onboarding ("install the SDK" snippet with the project's DSN).

Dashboard (`apps/web`, FA-17): React + Vite + TanStack Query, a ~100-line History API router (filters in the query string), no UI kit. The `web` role serves the build (`FARO_WEB_DIR`, default `apps/web/dist`) with `Content-Security-Policy: default-src 'self'` and no inline scripts or styles; hashed assets are cached for a year, `index.html` is revalidated, and client-side routes fall back to `index.html` except under `/api`. First-run setup and the empty states (create the first project, "no events yet" with the DSN) live in the scaffold; the full onboarding screen stays in FA-23.

UX baseline: keyboard navigable, WCAG 2.2 AA contrast, dark/light theme, empty states with next steps, all timestamps relative + absolute on hover, URLs encode filters (shareable links).

---

## 10. Security

- Threat model in `SECURITY.md` (assets: events, source code in source maps, tokens; actors: public internet, malicious app user, compromised CI).
- Public ingest keys are identifiers, not secrets: protected by allowed origins, rate limits and size limits. Secret API tokens are stored hashed (SHA-256), shown once, scoped, revocable; constant-time compare.
- Passwords: `scrypt` with per-user salt; login rate-limited per IP+email; generic error messages.
- Sessions: random 256-bit id, stored hashed, `HttpOnly; Secure; SameSite=Lax` cookie, idle + absolute expiry; CSRF: `SameSite` + required custom header on mutating requests.
- CORS for ingest: allowed origins per project. Dashboard API is same-origin only.
- All dashboard routes require session + membership; authorization checked per resource (test matrix).
- Webhook HMAC signatures with timestamp; SSRF guard on webhook targets.
- Scrubbing on both SDK and server (§4).
- No stack/source content ever executed or rendered as HTML (escape everything; CSP `default-src 'self'`; test with malicious payloads in messages, tags, file names and breadcrumbs).
- Supply chain: lockfile committed, `npm ci` only, Dependabot, CodeQL, npm provenance for published packages, no install scripts in SDKs.

---

## 11. Operations (`docs/OPERATIONS.md`)

- **Config**: environment variables validated with Zod at boot (fail fast with a readable list of errors); `.env.example` kept complete.
- **Deploy**: single Docker image (non-root, multi-stage, ~150 MB), `docker compose` with Postgres (+ optional Redis) for one-command start; native (no Docker) path documented.
- **Observability of faro itself**: structured JSON logs (`pino`), `/metrics` (ingest accepted/rejected/sampled, queue depth & age, worker latency, source map cache hit rate, alert deliveries), `/healthz` and `/readyz`.
- **Graceful shutdown**: stop accepting ingest, drain in-flight requests, finish or release reserved jobs, close pools — bounded by `FARO_SHUTDOWN_TIMEOUT`.
- **Backups**: `pg_dump` recipe + restore drill documented; source maps live in the DB so one backup covers everything.
- **Upgrades**: migrations run on boot behind an advisory lock (or `faro migrate` command); semver for the server; CHANGELOG.

---

## 12. Testing and quality bar

| Area | Tests |
|---|---|
| Protocol | Valid/invalid fixtures, limits/truncation, scrubbing (property test: scrubbed output never contains a seeded secret). |
| Stack parsing | Corpus of real-format (synthetic) stacks from V8, Firefox, Safari; each with expected frames. |
| Grouping | `test/grouping-corpus/`: ≥ 60 synthetic error cases labelled with their expected group; assertions: same-group pairs share a fingerprint, different-group pairs do not. Report precision/recall in test output. Fingerprints of a frozen snapshot must not change without a version bump. |
| Source maps | Build a fixture app with esbuild (minified + maps) in the test setup, throw known errors, assert resolved file/line/function. |
| Queue | One contract suite run against the PG queue and the Redis queue: at-least-once delivery, no loss on worker crash (kill mid-job → job re-delivered), visibility timeout, dead-letter after max attempts. |
| Concurrency | N parallel workers inserting events with the same fingerprint → exactly one issue, exact `event_count`; duplicate `eventId`s → stored once. |
| Ingest | Limits, schema errors, rate limit with `Retry-After`, idempotency (same `eventId` twice → 1 event), sampling determinism, CORS, backpressure `503`. |
| Auth | Permission matrix (anonymous / member / owner / other project) for every route. |
| SDKs | Unit (jsdom for browser), transport retry/backoff with fake timers, never-throws property test (fast-check random inputs to `captureException`). Bundle size budget. |
| Migrations | Up from empty, up from the previous release's schema with data. |
| Load | `bench/`: autocannon at a target rate (e.g. 1 000 events/s for 60 s on 4 cores) → zero lost events (count in DB = accepted count), p99 ingest latency reported. Numbers documented in README. |
| E2E | Playwright: start server + demo app → trigger browser error → issue appears with de-minified stack → resolve → trigger in newer release → regression badge + webhook file sink entry. |

Coverage gate: `packages/*` ≥ 90 % lines, `apps/server` ≥ 80 % (reported in CI, enforced from M2).

Definition of done v1: all above green in CI (load test can run as a separate nightly/manual workflow), docs complete, `docker compose up` works and a native Postgres path is documented.

---

## 13. Milestones

| # | Milestone | Exit criteria |
|---|---|---|
| M0 | Repo foundations: governance, scaffold, CI with Postgres + Redis | CI green on an empty workspace; templates, SECURITY.md, ADR 0001 |
| M1 | Protocol + grouping package (pure) with corpus | Corpora green, PROTOCOL.md + GROUPING.md |
| M2 | Server ingest + PG queue + worker + storage (no source maps) | Concurrency + idempotency tests green |
| M3 | Node SDK + demo app; **first end-to-end event (walking skeleton)** | `npm run demo` → issue row in DB |
| M4 | Browser SDK + CLI + source maps | esbuild fixture test green |
| M5 | Auth + API + dashboard | Issue list/detail usable; XSS tests green |
| M6 | Alerts, regressions, spikes, retention | Transition tests with fake clock |
| M7 | Redis queue, load test, Docker, hardening, docs, first release (`v0.1.0`) | Zero lost events; README numbers; tagged release |

---

## 14. Backlog (ready for the agent factory)

One task = one PR titled `FA-xx: …`, tests included, CI green, dependencies merged first. Status: ✅ done · 🚧 in progress · ⬜ todo.

| ID | Task | Depends | Acceptance criteria | Status |
|---|---|---|---|---|
| FA-00 | Repo governance: issue/PR templates, CODEOWNERS, SECURITY.md, CODE_OF_CONDUCT, Dependabot, ADR template | — | Files present; PR template mirrors CONTRIBUTING DoD | ✅ |
| FA-01 | Monorepo scaffold, TS strict, ESLint + Prettier, vitest, CI (Node 22/24) with PG + Redis services, ADR 0001 | FA-00 | `lint`, `typecheck`, `test`, `build` pass in CI | ✅ |
| FA-02 | `protocol`: Zod schema v1, limits, `normalizeEvent`, `scrub`, types, PROTOCOL.md | FA-01 | Valid/invalid fixture tests; scrub property test | ✅ |
| FA-03 | `grouping`: stack parsers (V8, Firefox/Safari) + corpus | FA-02 | Parser corpus passes | ✅ |
| FA-04 | `grouping`: frame normalization + message normalization | FA-03 | Unit tests per rule | ✅ |
| FA-05 | `grouping`: fingerprint algorithm v1 + grouping corpus (≥ 60 cases) + GROUPING.md | FA-04 | Precision/recall 100 % on corpus; frozen snapshot | ✅ |
| FA-06 | Server scaffold: Fastify, Zod config, pino, migrations runner, health/ready, test DB harness, graceful shutdown | FA-01 | Migrate up tests; boot fails on bad config | ✅ |
| FA-07 | Schema: projects, keys, tokens, issues, fingerprints, events (partitioned), dedupe, counts, jobs; ADR 0002 | FA-06 | Partition creation test | ✅ |
| FA-08 | Queue interface + PG implementation + contract suite; ADR 0003 | FA-06 | Crash/redelivery + dead-letter tests | ✅ |
| FA-09 | Ingest endpoint: key auth, CORS, limits, validation, sampling, rate limit, backpressure; ADR 0004 | FA-07, FA-08 | All ingest tests in §12 | ✅ |
| FA-10 | Worker: dedupe → normalize → fingerprint → upsert issue + event + hourly counts + tag values; ADR 0005 | FA-05, FA-09 | Concurrency + idempotency tests | ✅ |
| FA-11 | `sdk-core` + Node SDK: init, capture, hooks, transport, flush, scrubbing, rate guard | FA-03 | Never-throws property, retry tests | ✅ |
| FA-12 | Demo app (Node) + first E2E (event → issue in DB) | FA-10, FA-11 | Green in CI | ✅ |
| FA-13 | Browser SDK + breadcrumbs + size budget | FA-11 | jsdom tests, ≤ 8 kB gz | ✅ |
| FA-14 | Releases + API tokens + source map upload + resolution + byte-bounded cache | FA-10, FA-15 | esbuild fixture test; ingest key rejected on upload | ✅ |
| FA-14b | `faro-cli`: releases + sourcemaps upload | FA-14 | Uploads esbuild fixture; reports unmatched maps | ✅ |
| FA-15 | Auth (users, sessions, first-run setup), projects, members, keys/tokens API, audit log | FA-07 | Permission matrix tests | ✅ |
| FA-16 | Issues API: list/filter/cursor, detail, events, counts, tags, status changes, merge; OpenAPI | FA-15, FA-10 | API tests | ✅ |
| FA-17 | Dashboard scaffold (auth, layout, theme) + issues list; `web` role serves it with CSP | FA-16 | Component tests; a11y lint clean; WCAG AA contrast test; API contract test | ✅ |
| FA-18 | Issue detail screen (stack, breadcrumbs, tags, events, trend) + triage actions | FA-17 | XSS payload test (every field); lint bans `dangerouslySetInnerHTML` | ✅ |
| FA-19 | Regressions + ignore conditions (absolute event count, date) + resolve in next release; ADR 0006 | FA-10, FA-14 | Tests per transition (pure, fake clock) + worker races | ✅ |
| FA-20 | Alert rules API + outbox + webhook (HMAC, SSRF guard) + file sink + throttling + spike detection | FA-19 | Tests with fake clock; SSRF, signature, retry and race tests | ✅ |
| FA-21 | Retention + partition maintenance job; also prunes expired sessions (`pruneSessions`), old `event_dedupe` rows and old sent/failed alert deliveries | FA-07 | Drops old partitions in test | ⬜ |
| FA-22 | Redis queue implementation passing the contract suite + Redis rate limiter | FA-08 | Same suite green | ⬜ |
| FA-23 | Releases + alert rules + settings/keys/tokens screens + onboarding | FA-17 | Component tests | ⬜ |
| FA-24 | Full Playwright E2E (§12) | FA-18, FA-20 | Green in CI | ⬜ |
| FA-25 | Load test + README numbers + hardening fixes | FA-22 | Zero lost events at target rate | ⬜ |
| FA-26 | Dockerfile + compose + OPERATIONS.md + `/metrics` | FA-10 | `docker compose up` → demo event visible | ⬜ |
| FA-27 | Release pipeline: Changesets, npm provenance, `v0.1.0` tag, CHANGELOG | FA-24, FA-25 | Dry-run publish in CI | ⬜ |

### Later ideas

- Plug faro into `cauce` and `speech-therapy-hub` (local/dev) as real dogfooding.
- Code context: show surrounding source lines from source maps' `sourcesContent`.
- Issue ownership rules by path.
- OpenTelemetry exception ingestion adapter.
- Source maps in object storage (S3-compatible) behind the same interface.

---

## 15. Risks

| Risk | Mitigation |
|---|---|
| Over-grouping or under-grouping | Corpus with explicit expectations; fingerprint versioning; merge tool; `fingerprint_input` stored for debugging. |
| Personal data in events | Scrub on both sides with one shared function; user id only; documented; no real data in fixtures. |
| Partitioned unique constraints | `event_dedupe` table (ADR 0002). |
| Source map memory blow-up | Size caps per release + LRU by bytes. |
| Public ingest key abuse (spam) | Allowed origins, per-project rate limit, size limits, backpressure; keys rotatable. |
| Source code leak via source maps | Upload requires secret scoped token; maps never served back raw to unauthenticated users. |
| Hot rows during spikes | In-batch aggregation, lock ordering (ADR 0005). |
| Queue growth when workers are down | Backpressure `503`, queue depth metric, dead-letter. |
| Scope creep (it's a side project) | Non-goals list; walking skeleton by M3; each task ≤ ~400 lines. |
| Name clash: Grafana already ships a frontend observability SDK called "Faro" (`@grafana/faro-*`) | Never publish under a `faro` npm name that could be confused with it; publishable packages use scope `@gonzalolavin99/faro-*`; internal workspace packages are private `@faro/*`. Revisit the name before `v0.1.0`. |

---

## 16. Plan review r2 (2026-12)

Review of r1 by role, as a full software team would do it. Every item below is already applied in the sections above.

| Role | Finding in r1 | Change |
|---|---|---|
| Product | No measurable success criteria; no onboarding story. | §1 success metrics; first-run setup + onboarding screen (§9, FA-23). |
| Architect | Idempotency at ingest conflicted with partitioned tables and the Redis queue path. | Dedupe moved to the worker transaction with `event_dedupe` (§6, §7.4, ADR 0002). |
| Architect | `/issues/merge` "moves fingerprint alias" but no alias table existed. | `issue_fingerprints` table (§8). |
| Architect | Queue semantics (visibility, poison jobs) undefined. | At-least-once + dead-letter + `LISTEN/NOTIFY` (§3.1). |
| Architect | Alerts could be lost or sent for rolled-back events. | Transactional outbox (§7.4–7.5). |
| Backend | Protocol inconsistent: `fingerprint` used by §7.3 but missing from the schema; `captureMessage` had no valid shape; no `info` level. | Schema fixed (§4). |
| Backend | Postgres token bucket = a DB write on every ingest request, incompatible with p99 < 20 ms. | In-process bucket by default, Redis when available (§6). |
| Backend | Hot-row contention on `issues`/counters during spikes. | In-batch aggregation + lock ordering (§7.4, ADR 0005). |
| Backend | Tag distribution over `jsonb` payloads would need full scans; search had no index. | `issue_tag_values` table; trigram index (§8). |
| Backend | Server needs the same stack parser as SDKs (for `rawStack`). | Parsers live in `packages/grouping`; `sdk-core` reuses them (§3.3). |
| Security | Source-map upload authenticated with the *public* ingest key (anyone could overwrite maps or read release data). | Separate secret scoped API tokens (§2, §7.2, §10, ADR 0004). |
| Security | No password hashing, session, CSRF, login rate-limit or webhook SSRF decisions. | Specified in §10. |
| Security | No vulnerability disclosure process or supply-chain controls. | `SECURITY.md`, Dependabot, CodeQL, provenance (FA-00, §10). |
| Frontend / UX | Screens listed without UX/a11y baseline; FA-17/FA-23 had no acceptance criteria. | UX baseline (§9); criteria added (§14). |
| QA | No migration, auth-matrix or coverage gates; no snapshot guard for fingerprints. | §12 extended. |
| DevOps / SRE | No deploy artifact, metrics, health checks, graceful shutdown, backups or backpressure. | §11 Operations, `/metrics`, FA-26, backpressure (§6). |
| DevOps | Node ≥ 20 is end-of-life (April 2026). | Node ≥ 22, CI on 22 and 24 (§3.2). |
| Release mgmt | No versioning or publishing process; CLI for source maps missing. | Changesets + provenance (FA-27); `faro-cli` (§5.4, FA-14b). |
| Tech writing | Only PLAN/PROTOCOL/GROUPING planned. | `OPERATIONS.md`, ADRs, OpenAPI, CHANGELOG. |
| Eng. management | Backlog lacked status tracking and governance task. | Status column; FA-00. |
| Product / UX (FA-17) | The issues list had no first-run path: setup creates an admin without projects, and the API gives no DSN without `FARO_PUBLIC_URL`. | Admins create the first project from the empty state; the "no events yet" state shows the DSN (guessed from the dashboard origin, with a hint, when the server has no public URL). |
| Security (FA-17) | Nothing served the dashboard, so its CSP and caching were undecided; cached data of a logged-out user could survive in memory. | `web` role with a strict CSP and security headers, tested; any `401` or logout drops every cached response. |
| QA (FA-17) | "Component tests" alone would not catch drift between the dashboard's types and the API, nor contrast regressions. | Contract test against `docs/openapi.json`; contrast test of every theme token pair (AA 4.5:1 text, 3:1 non-text); jsx-a11y strict lint (`eslint-plugin-jsx-a11y-x`, the ESLint 10 fork). |
| Product (FA-18) | The detail screen could show an issue but not act on it, although the status API (resolve, in next release, ignore until N / date, reopen) existed. | Triage actions on the detail screen; the list and tab counts refresh. Assignment needs a member picker: FA-23. |
| Security / QA (FA-18) | "XSS payload test" covered only the title in practice. | One test puts payloads in every rendered field (title, culprit, exception chain, frames, raw stack, breadcrumbs and their data, context incl. a `javascript:` URL, tags, extra, events list, tag distribution) and checks no element, link or handler is created; ESLint forbids `dangerouslySetInnerHTML` in the dashboard. |
| UX (FA-18) | Client-side navigation left focus where it was. | Focus moves to the main content on route changes; the selected event and trend range live in the URL. |
| Architect (FA-19) | "Newer event" was undefined: queue backlog and offline clients would re-open fixed bugs, and "latest release" by insert time picked hotfixes of old lines. | ADR 0006: received after the resolution and not captured >5 min before it; semver-first release order, also for "resolve in next release". |
| QA (FA-19) | Transitions needed a clock to test and could race between workers. | Pure decision function fed with event times (fake clock); transition reported once under parallel workers; batches return transitions for FA-20. |
| Security (FA-20) | A file sink with a free path would let any project owner write files on the server; webhook URLs (often secret tokens) were readable by members; SSRF checks before connecting are bypassable by DNS rebinding and redirects. | File sinks only inside the operator's `FARO_ALERT_FILE_DIR`, by file name; alert API owner-only, secrets shown once; the guard runs in the connection's own DNS lookup, IP literals checked too, redirects never followed. |
| Backend / SRE (FA-20) | Spike detection on every batch would add queries exactly when the system is busiest; at-least-once delivery needs an id. | Throttle checked before counting; baseline excludes the window; `x-faro-delivery` id stable across retries; exponential backoff to a final `failed` state visible in `/alert-deliveries`; outbox pruning added to FA-21. |
| Backend (FA-14) | Multipart upload added a dependency and made retries all-or-nothing; scopes differed between §2 and the API. | One `PUT` per map (§7.2); scopes `releases:write`, `sourcemaps:write`, `project:read` everywhere. |
