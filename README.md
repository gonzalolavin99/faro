# faro

Small, self-hosted **error tracking** for Node and browser apps: SDKs capture exceptions with context and breadcrumbs, the server groups them into issues, de-minifies stacks with source maps, and alerts on new issues, regressions and spikes. One Node service + PostgreSQL (Redis optional). No external services.

> **Status: early development** (milestone M1). Full design and task backlog: [`docs/PLAN.md`](docs/PLAN.md).
> Not affiliated with Grafana Faro.

## Planned features

- **SDKs** for Node and the browser — never crash the host app, batched transport with retries and backoff, automatic breadcrumbs, privacy scrubbing (no emails, IPs or secrets).
- **Ingest** with size limits, per-project rate limiting, deterministic sampling and idempotent event IDs.
- **Grouping** by fingerprint of normalized in-app frames, with a labelled test corpus and versioned algorithm.
- **Source maps** per release to turn minified stacks back into original files and functions.
- **Issues** with resolve / ignore-until / regression detection by release, merge.
- **Alerts** (new issue, regression, spike) to signed webhooks or a local file sink.
- **Dashboard** in React: issues, stack traces, breadcrumbs, tags, trends, releases.
- **Storage** in PostgreSQL with daily partitions and retention; queue on Postgres (`SKIP LOCKED`) or Redis streams.

## Architecture

```
app + SDK ──► ingest (Fastify) ──► queue ──► worker: normalize → source maps → fingerprint → issue upsert → alerts
                                                     │
                                            PostgreSQL (+ Redis)  ◄── API ◄── React dashboard
```

## Development

Requires Node ≥ 22 and PostgreSQL ≥ 15 (Redis 7 optional).

```bash
npm ci
cp apps/server/.env.example apps/server/.env
npm run db:migrate
npm run dev            # server + worker + dashboard
npm run demo           # demo app that throws on purpose
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © 2026 Gonzalo Lavín
