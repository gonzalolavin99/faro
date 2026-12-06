# Security policy

## Reporting a vulnerability

Please report vulnerabilities **privately** through
[GitHub Security Advisories](https://github.com/gonzalolavin99/faro/security/advisories/new).
Do not open a public issue. You will get an acknowledgement within 7 days.

Only the latest `main` (and, after `v0.1.0`, the latest minor release) receives fixes.

## Threat model (summary)

| Asset | Threat | Control |
|---|---|---|
| Captured events | Personal data leaking into storage | Scrubbing in SDK **and** server with one shared function; user id only; no IPs stored |
| Source maps (original source code) | Upload/overwrite by outsiders, leak to the public | Upload requires a secret scoped API token; maps are never served raw to unauthenticated users |
| Public ingest keys | Spam / resource exhaustion | Allowed origins, per-project rate limits, size limits, backpressure, key rotation |
| API tokens, sessions | Theft, replay | Stored hashed, scoped, revocable; `HttpOnly; Secure; SameSite` cookies; CSRF header |
| Dashboard | XSS through event content | Everything escaped, strict CSP, malicious-payload tests |
| Webhooks | SSRF, spoofing | Private ranges blocked by default; HMAC signature with timestamp |

The full design lives in [`docs/PLAN.md` §10](docs/PLAN.md#10-security).
