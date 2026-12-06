# Contributing

Work is done task by task from the backlog in [`docs/PLAN.md` §13](docs/PLAN.md#13-backlog-ready-for-the-agent-factory). Humans and AI agents follow the same rules.

## Workflow

1. Take the next task whose dependencies are merged. One task = one branch = one PR.
2. Branch `fa-05-fingerprint-v1`, PR title `FA-05: Fingerprint algorithm v1`.
3. Read the PLAN section the task references. If the plan is wrong or missing something, update it **in the same PR** and explain why.
4. PR description: what changed, how it was tested, which acceptance criteria are met, open questions.

## Definition of done

- [ ] Backlog acceptance criteria met.
- [ ] Tests for the happy path and the edge cases listed in the plan.
- [ ] `npm run lint`, `npm run typecheck`, `npm test` pass locally and in CI.
- [ ] `packages/grouping` stays pure (no IO, no dependencies).
- [ ] SDK changes: never-throws tests still pass and the browser bundle stays within budget.
- [ ] Grouping changes: corpus updated, fingerprint version bumped if existing groups would change, `docs/GROUPING.md` updated.
- [ ] Protocol changes: `docs/PROTOCOL.md` updated and backwards compatibility considered.

## Rules

- **No real personal data** in fixtures, corpus or screenshots: stacks, messages and users are synthetic.
- Everything user-provided is escaped when rendered (stack traces, messages, tags).
- No secrets in the repo; `.env` is git-ignored, `.env.example` is kept updated.
- Tests run offline after `npm ci` (Postgres/Redis local or CI services).
- Conventional commits; PRs under ~400 changed lines excluding fixtures.

## Commands

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run test:e2e
npm run bench          # load test (manual / nightly)
npm run db:migrate
npm run dev
```
