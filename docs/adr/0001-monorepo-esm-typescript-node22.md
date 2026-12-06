# 0001. Use an ESM-only TypeScript monorepo on Node ≥ 22

- Status: accepted
- Date: 2026-12-06
- Task: FA-01

## Context

faro ships a server, a dashboard, two SDKs, a CLI and pure libraries (protocol, grouping) that must stay in lock-step. The SDKs and the server must share the same schema and stack parser. Node 20 reached end-of-life in April 2026.

## Decision

- One repository with **npm workspaces** (`packages/*`, `apps/*`). Internal packages are `private` and named `@faro/*`.
- **ESM only** (`"type": "module"`, `module: NodeNext`). SDK bundles may additionally emit IIFE for `<script>` use.
- **TypeScript strict** plus `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. TypeScript 6.0 is pinned because `typescript-eslint` does not support 7.x yet.
- Each package exposes a `source` export condition pointing at `src/index.ts`. Vitest and `tsc` resolve it, so tests and typechecking never need a prior build; `dist/` is only for publishing and production.
- **Node ≥ 22.12**, CI on 22 and 24.
- ESLint flat config with type-aware `typescript-eslint` rules (`no-floating-promises` matters for a server that must never crash on a forgotten promise) + Prettier.

## Alternatives considered

| Option | Why not |
|---|---|
| pnpm / Turborepo / Nx | Extra tooling for a repo of this size; npm workspaces are enough and need nothing installed. |
| Biome instead of ESLint | Faster, but lacks type-aware rules like `no-floating-promises`. |
| Dual CJS/ESM packages | Complexity and dual-package hazards; all supported Node versions load ESM. |
| TypeScript 7 (native) | Not yet supported by `typescript-eslint`; revisit when it is. |

## Consequences

- Imports inside packages use explicit `.js` extensions.
- Adding a package = `package.json` with the `source` condition + `tsconfig.build.json` + an entry in the root `build` script.
