## Task

FA-xx — link to the backlog row in `docs/PLAN.md` §14.

## What changed

<!-- Short summary. If the plan changed, explain why. -->

## How it was tested

<!-- Commands run, new tests, manual checks. -->

## Definition of done

- [ ] Backlog acceptance criteria met
- [ ] Tests for the happy path and the edge cases listed in the plan
- [ ] `npm run lint`, `npm run typecheck`, `npm test` pass locally and in CI
- [ ] `packages/grouping` stays pure (no IO, no runtime dependencies)
- [ ] SDK changes: never-throws tests pass and the browser bundle stays within budget
- [ ] Grouping changes: corpus updated, fingerprint version bumped if existing groups change, `docs/GROUPING.md` updated
- [ ] Protocol changes: `docs/PROTOCOL.md` updated, backwards compatibility considered
- [ ] ADR added/updated if an architectural decision was made
- [ ] No real personal data in fixtures or screenshots

## Open questions
