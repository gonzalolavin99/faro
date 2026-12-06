# 0004. Public ingest keys and secret scoped API tokens are different things

- Status: accepted
- Date: 2026-12-06
- Task: FA-09

## Context

Browser SDKs embed their key in a public JavaScript bundle: anyone can read it. Plan r1 used that same key to upload source maps, which would let anyone overwrite a release's maps (breaking de-minification) or probe release data. We also need cheap key checks on the ingest hot path.

## Decision

- **Public ingest key** (`fpk_…`, 144 random bits): an *identifier* that can only send events to one project. Stored in clear in `project_keys.public_key` (it is not a secret, and plain storage allows a direct lookup). Protection comes from per-project **allowed origins** (browser requests with a non-allowed `Origin` get `403`; requests without `Origin`, i.e. server SDKs, are allowed), rate limits, size limits and backpressure. Keys can be rotated and revoked.
- **Secret API token** (`fat_…`, 256 random bits): for CI and the CLI (source maps, releases). Shown once, stored as SHA-256 in `api_tokens.token_hash`, carries explicit `scopes`, revocable, `last_used_at` tracked. Ingest keys are never accepted where a token is required.
- **Allowed origins default to none.** A new project accepts server-side events immediately; browser events require configuring origins (the onboarding screen asks for them). `*` is allowed only when set explicitly.
- **Lookup cache.** Ingest resolves `projectId → { settings, active public keys }` from an in-process cache (60 s TTL, unknown projects cached 10 s). Revocations therefore take effect within 60 s, which is documented.
- Keys travel in the `X-Faro-Key` header, or `?key=` for `navigator.sendBeacon`, which cannot set headers. Both are redacted from logs.

## Alternatives considered

| Option | Why not |
|---|---|
| One key type for everything | Leaks write access to source maps through public bundles. |
| Hash public keys too | No security gain for a public value; prevents displaying the DSN again in the dashboard. |
| Signed short-lived browser tokens | Needs a backend endpoint in every app; too much friction for v1. |
| Allow all origins by default | Makes spam from any website trivial for projects that never configured origins. |

## Consequences

- Revocation is eventually consistent (≤ 60 s).
- Source-map upload (FA-14) and the CLI (FA-14b) depend on API tokens (FA-15).
