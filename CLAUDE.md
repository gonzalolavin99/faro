# Working on faro

faro is a self-hostable error tracker (SDKs → ingest → Postgres queue → worker → issues → API → dashboard). Read `docs/PLAN.md` first: §14 is the backlog with a status column (✅ done, ⬜ to do); work through it in order of dependencies. ADRs are in `docs/adr/`, the API in `docs/API.md` and `docs/openapi.json`.

## Rules from the owner

- Commits: author and committer `Gonzalo Lavín <gonzalolavin99@gmail.com>`, **no `Co-Authored-By` or other trailers**. Use
  `git -c user.name="Gonzalo Lavín" -c user.email="gonzalolavin99@gmail.com" commit …`.
- Push every finished task to `main` (`git push origin HEAD:main`) and to the session's working branch. Never force-push.
- One commit per backlog task: `feat(<area>): <what> (FA-xx)`, with a body listing the main changes. Mark the task ✅ in `docs/PLAN.md` in the same commit.
- After pushing, wait for the CI and CodeQL runs of that commit to be green (`gh api "repos/gonzalolavin99/faro/actions/runs?head_sha=<sha>"`).
- Talk to the owner in Spanish; code, comments and docs are in English.

## Setup and checks

```sh
service postgresql start            # stops between sessions; role faro/faro is a superuser
export FARO_TEST_DATABASE_URL=postgres://faro:faro@localhost:5432/faro_test
npm run check                       # prettier --check, eslint (0 warnings), typecheck, all tests
npm run build
```

- Run a single file: `npx vitest run apps/server/test/api-issues.test.ts`.
- DB tests create a throwaway database each (`apps/server/test/helpers/db.ts`); API tests use `apps/server/test/helpers/api.ts` (`buildTestApp`, `createUser`, `as(app, cookie)` adds the CSRF header).
- Changed an API route? Add it to `ROUTES` in `apps/server/src/api/openapi.ts` and run `npm run openapi -w @faro/server` (a test fails otherwise).

## Conventions

- TypeScript strict with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`; ESLint `strictTypeChecked`. Prefer fixing types over disabling rules; when a disable is right, give the reason in the comment.
- Packages resolve to their sources through the `source` export condition (vitest, tsconfig): no build needed for tests.
- Never edit a merged migration: add `apps/server/src/migrations/000N_*.ts` (with a dev-only `down`), register it in `migrations/index.ts` and update `db/schema.ts`.
- Errors in the API: throw `ApiError(status, code, message)` (`src/http-error.ts`); the shape is `{ error: { code, message, details? } }`. Validate input with `parse(zodSchema, value)` (`src/api/shared.ts`).
- Authorization: `requireProject(db, req, id, 'read' | 'manage')` or `requireProjectOrToken`; resources of other projects answer 404. Record administrative changes with `audit()`.
- Queue jobs are delivered at least once: handlers must be idempotent.
- Tests cover behaviour and failure paths (permissions, races, limits), not only the happy path.
