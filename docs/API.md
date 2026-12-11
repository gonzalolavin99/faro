# Management API (`/api/v1`)

Used by the dashboard (session cookie) and, for a few endpoints, by CI (secret API tokens). The OpenAPI 3.1 document is generated from the same Zod schemas that validate requests: [`docs/openapi.json`](openapi.json), also served at `/api/v1/openapi.json` (regenerate with `npm run openapi -w @faro/server`; a test fails when it is stale or a route is undocumented).

All errors have one shape: `{ "error": { "code": "…", "message": "…", "details"?: … } }`. Responses are never cached (`Cache-Control: no-store`) and no CORS headers are sent: the API is same-origin.

## Authentication

| | |
|---|---|
| Dashboard | `faro_session` cookie: 256 random bits, stored as SHA-256, `HttpOnly; SameSite=Lax` (+ `Secure` behind https). Idle expiry (`FARO_SESSION_IDLE_HOURS`, default 7 days) slides with activity; absolute expiry `FARO_SESSION_MAX_DAYS` (30). |
| CSRF | Every non-GET request must carry an `x-faro-csrf` header (any value). Browsers cannot add it cross-site without a CORS preflight, which this API never approves. |
| CI / CLI | `Authorization: Bearer fat_…` secret API token, scoped to one project (`releases:write`, `sourcemaps:write`, `project:read`). Public ingest keys (`fpk_…`) are rejected with `wrong_key_type`. |

Passwords: scrypt (N=2¹⁷, r=8, p=1, per-user salt, NFKC-normalized), at least 10 characters. Login answers the same `invalid_credentials` for an unknown email, a wrong password and a disabled account, takes the same time for all three, and is rate-limited per IP+email and per IP (`429` with `Retry-After`).

| Method | Path | |
|---|---|---|
| GET | `/auth/setup` | `{ setupRequired }`: true until the first user exists |
| POST | `/auth/setup` | `{ email, name, password }` → creates the first admin and logs in. `409 already_set_up` afterwards (safe against concurrent calls). |
| POST | `/auth/login` | `{ email, password }` → sets the session cookie |
| POST | `/auth/logout` | deletes the session |
| GET | `/auth/me` | current user and their projects with roles |
| POST | `/auth/password` | `{ currentPassword, newPassword }`; logs out every other session |

## Authorization

| Role | Can |
|---|---|
| admin (server-wide) | everything, on every project; create projects and users |
| owner (per project) | edit the project and its settings, members, keys and tokens; read the audit log |
| member (per project) | read the project, its members and public keys (to get the DSN) |
| anyone else | nothing: a project they do not belong to answers `404`, so ids cannot be probed |

The full matrix is executable: `apps/server/test/api-projects.test.ts`.

## Users (admins)

| Method | Path | |
|---|---|---|
| GET | `/users` | |
| POST | `/users` | `{ email, name, password, isAdmin? }`; `409 email_taken` |
| PATCH | `/users/:id` | `{ name?, isAdmin?, disabled? }`; disabling ends the user's sessions; you cannot demote or disable yourself |

## Projects

| Method | Path | Role | |
|---|---|---|---|
| GET | `/projects` | any user | projects you belong to (admins: all) |
| POST | `/projects` | admin | `{ slug, name }` → project, default public key and DSN; creator becomes owner |
| GET | `/projects/:id` | member | includes `settings` |
| PATCH | `/projects/:id` | owner | `{ name?, settings? }`; settings merge key by key, `null` removes one |
| GET | `/projects/:id/members` | member | |
| POST | `/projects/:id/members` | owner | `{ email, role }`: add or change role. A project always keeps one owner (`409 last_owner`). |
| DELETE | `/projects/:id/members/:userId` | owner | |
| GET | `/projects/:id/keys` | member | public ingest keys with their DSN |
| POST | `/projects/:id/keys` | owner | `{ label? }` |
| DELETE | `/projects/:id/keys/:keyId` | owner | revoke (idempotent); ingest on this node rejects it at once, other nodes within `FARO_PROJECT_CACHE_TTL_MS` |
| GET | `/projects/:id/tokens` | owner | never includes the token itself |
| POST | `/projects/:id/tokens` | owner | `{ label, scopes }` → the token, **shown once** |
| DELETE | `/projects/:id/tokens/:tokenId` | owner | revoke (idempotent) |
| GET | `/projects/:id/audit?before&limit` | owner | newest first; page with `nextBefore` |

Settings: `allowedOrigins` (http(s) origins or `*`), `sampleRate` (0–1), `rateLimitPerMinute`, `retentionDays` (1–365), `roots` (path prefixes stripped from stack frames).

## Releases and source maps

These endpoints accept a session (dashboard) **or** a secret API token (CI). Token requests need no CSRF header.

| Method | Path | Session role | Token scope | |
|---|---|---|---|---|
| GET | `/projects/:id/releases?before&limit` | member | `project:read` | newest first, with source map count and bytes |
| POST | `/projects/:id/releases` | owner | `releases:write` | `{ version }`; `201` created, `200` if it existed. Releases are also created when an event first reports them. |
| GET | `/projects/:id/releases/:version/sourcemaps` | member | `project:read` | names and sizes |
| PUT | `/projects/:id/releases/:version/sourcemaps?name=~/assets/app.js` | owner | `sourcemaps:write` | body: the map JSON (`Content-Encoding: gzip` allowed). `201` new, `200` replaced. |

- `name` is the URL of the minified file, either full (`https://cdn.example.com/assets/app.js`) or host-agnostic (`~/assets/app.js`); query strings are ignored. A frame from `https://any.host/assets/app.js?v=3` matches the full URL first, then `~/assets/app.js`.
- Limits: `FARO_SOURCEMAP_MAX_FILE_MB` (20) per map, `FARO_SOURCEMAP_MAX_RELEASE_MB` (50) per release (`413 file_too_large` / `release_too_large`). Invalid maps are refused (`400 invalid_sourcemap`).
- Uploading schedules a re-symbolication of the release's events from the last 24 hours (one job per release per 30 s). Events keep their issue: the fingerprint is fixed when an event is first processed, so upload maps **before** deploying.
- Frames without a matching map keep their minified location and are flagged `unresolved`; the event is never dropped.

## Issues

Every member of a project can read and triage its issues. Issues of other projects answer `404`.

| Method | Path | |
|---|---|---|
| GET | `/projects/:id/issues` | `status` (`unresolved` default, `resolved`, `ignored`, `all`), `level`, `release`, `environment`, `q` (title or culprit, literal text), `sort` (`last_seen`, `first_seen`, `events`), `limit` (≤ 100), `cursor`. Each issue has `stats24h`: events per hour for the sparkline. |
| GET | `/projects/:id/issues/summary` | counts per status (tabs) |
| GET | `/issues/:id` | detail, `fingerprintInput` (why it grouped), `mergedFingerprints`, `latestEvent` (by arrival) |
| PATCH | `/issues/:id` | `{ assigneeId }`: a project member, or `null` |
| GET | `/issues/:id/events?cursor&limit` | newest first: id, time, release, environment, message, user id |
| GET | `/issues/:id/events/:eventId` | full payload (with `minified` frames when source maps applied) |
| GET | `/issues/:id/counts?range=24h\|7d\|30d\|90d` | hourly (24h, 7d) or daily points, gaps filled with 0 |
| GET | `/issues/:id/tags?limit=10` | top values per tag key with the key's total |
| POST | `/issues/:id/status` | `{ status: 'resolved', inNextRelease? }` · `{ status: 'ignored', untilEvents?, untilDate? }` · `{ status: 'unresolved' }` |
| POST | `/issues/merge` | `{ issueIds, into? }`: same project only |

- Cursors are opaque and tied to their `sort`; a cursor from another sort answers `400 invalid_cursor`. Pages are keyset-based: stable while new events arrive.
- **Resolve** re-opens the issue as a **regression** (`regressedAt`) on the first event received after the resolution, unless it was captured more than 5 minutes before it (late deliveries). **Resolve in next release** records the project's newest release (semver order, else first seen: [ADR 0006](adr/0006-release-ordering-and-issue-transitions.md)); only events of a newer release re-open it, events without a release never do. It needs at least one release (`400 no_release`).
- **Ignore** without conditions is forever. `untilEvents: N` stores the absolute event count to re-open at (current count + N); `untilDate` re-opens on the first event received at or after that time; with both, the first one met. Re-opening clears the conditions and is not a regression.
- **Merge** moves fingerprints, events, hourly counts and tag values to the kept issue (`into`, default the first id) and deletes the others; later events with any of the fingerprints join the kept issue. If the worker races a merge, it follows the new alias instead of keeping a duplicate issue.

## Alerts

Owners only (webhook URLs are often secrets themselves). Rules fire on `new_issue`, `regression` (FA-19) or `spike`; the worker writes alerts to an outbox **in the same transaction** as the events that caused them, and a sender loop in the worker role delivers them (at least once).

| Method | Path | |
|---|---|---|
| GET | `/projects/:id/alert-rules` | never includes secrets (`secretSet`) |
| POST | `/projects/:id/alert-rules` | `{ name, trigger, conditions?, action, throttleMinutes? (60), enabled? }` → `201` with the webhook `secret`, **shown once** |
| PATCH | `/projects/:id/alert-rules/:ruleId` | any of the above but `trigger`; `rotateSecret: true` returns a new secret |
| DELETE | `/projects/:id/alert-rules/:ruleId` | pending deliveries of the rule are dropped |
| POST | `/projects/:id/alert-rules/:ruleId/test` | `202 { deliveryId }`: queues a `test` delivery |
| GET | `/projects/:id/alert-deliveries?ruleId&before&limit` | newest first: state (`pending`, `sent`, `failed`), attempts, last error |

- **Conditions:** `environment` (exact), `minLevel` (`info` < `warning` < `error` < `fatal`), and for spike rules `spike: { count, windowMinutes, factor }`: at least `count` events in the last `windowMinutes` **and** at least `factor` × the issue's usual rate for a window that long (from the 24 hours before the window). For spikes the level applies to the issue and the environment to the counted events.
- **Throttle:** one alert per rule and issue per `throttleMinutes` (0 = no throttle); atomic, so concurrent workers cannot both fire.
- **Actions:** `{ type: 'webhook', url }` (http/https, no `user:password@`) or `{ type: 'file', file }`: JSON lines appended to `<FARO_ALERT_FILE_DIR>/<file>` (a plain file name; file sinks are refused while the operator has not set the directory).
- **Delivery:** `POST` with a JSON body, 10 s timeout (`FARO_ALERT_TIMEOUT_MS`), redirects not followed, any non-2xx is a failure. Retries back off 30 s, 1 min, 2 min … (max 1 h) up to `FARO_ALERT_MAX_ATTEMPTS` (8), then the delivery is `failed`.
- **SSRF guard:** webhooks to loopback, private, link-local (cloud metadata), CGNAT, multicast and reserved addresses are refused, checked on the address actually connected to (no DNS rebinding). `FARO_ALERT_ALLOWED_HOSTS` exempts named hosts; `FARO_ALERT_ALLOW_PRIVATE=true` turns the guard off.

Webhook request:

```http
POST /your/endpoint
content-type: application/json
x-faro-event: new_issue            # regression | spike | test
x-faro-delivery: 1234              # same id on every retry: deduplicate with it
x-faro-signature: t=1765368000,v1=5f2c…   # HMAC-SHA256(secret, "<t>.<raw body>"), hex

{ "id": "1234", "kind": "new_issue", "triggeredAt": "…", "url": "https://faro.example/issues/42",
  "project": { "id", "slug", "name" }, "rule": { "id", "name" },
  "issue": { "id", "title", "culprit", "level", "status", "eventCount", "firstSeen", "lastSeen", "firstRelease", "lastRelease" },
  "event": { "eventId", "level", "environment", "release" },            // new_issue, regression
  "spike": { "count", "windowMinutes", "baselinePerWindow" } }        // spike
```

Verify before trusting it: recompute the HMAC over the **raw** body with the rule's secret, compare in constant time, and reject timestamps more than 5 minutes old (replays). Reference implementation: `verifySignature` in `apps/server/src/alerts/deliver.ts`. `url` is present when the server has `FARO_PUBLIC_URL`.

## Audit log

Every administrative change is recorded with the actor, target and details: `auth.setup`, `user.create`, `user.update`, `user.password_change`, `project.create`, `project.update`, `member.set`, `member.remove`, `key.create`, `key.revoke`, `token.create`, `token.revoke`, `release.create`, `sourcemap.upload` (with `via: user|token`), `issue.resolve`, `issue.ignore`, `issue.reopen`, `issue.assign`, `issue.merge`, `alert_rule.create`, `alert_rule.update`, `alert_rule.delete`, `alert_rule.test`. Entries survive the deletion of their user or project.
