# faro

Small, self-hosted **error tracking** for Node and browser apps: SDKs capture exceptions with context and breadcrumbs, the server groups them into issues, de-minifies stacks with source maps, and alerts on new issues, regressions and spikes. One Node service + PostgreSQL (Redis optional). No external services.

> **Status: early development** — milestone M3 reached: an app with the Node SDK sends errors that are grouped into issues. Full design and task backlog: [`docs/PLAN.md`](docs/PLAN.md).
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
cp apps/server/.env.example apps/server/.env   # set FARO_DATABASE_URL
npm run dev                                    # server: ingest, worker, API (migrates on boot)
npm run dev:web                                # dashboard with hot reload on :5173 (proxies /api)

# in another terminal: create a project and send the demo's errors
npm run project:create -- --slug demo --root "$PWD"   # prints FARO_DSN=…
FARO_DSN=<printed dsn> npm run demo                    # or: npm run demo -- crash

npm run check          # format, lint, typecheck, tests
```

Open the dashboard (`http://localhost:5173` in development; after `npm run build` the server serves it itself at `http://localhost:3000`): the first visit creates the admin account, then a project and its DSN.

Database tests create throwaway databases through `FARO_TEST_DATABASE_URL` (a role allowed to `CREATE DATABASE`); without it they are skipped locally and required in CI.

Progress is tracked in the backlog table of [`docs/PLAN.md` §14](docs/PLAN.md#14-backlog-ready-for-the-agent-factory).

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © 2026 Gonzalo Lavín
