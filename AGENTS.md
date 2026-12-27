# Agent instructions

Read [CONTEXT.md](./CONTEXT.md) before changing code. It defines Hosti's words and rules. See [CHECKS.md](./CHECKS.md) for what the tools enforce and what still needs review.

When the work has a Desk task, start the branch name with its ref, such as `hosti-123-short-description`, or put `HOSTI-123` in the pull request title. Desk then links the pull request to the task by itself.

## Commands

This repository uses pnpm 12 workspaces and Turborepo. `packageManager` pins pnpm 12.5.1. Use Corepack and do not add another package manager or lockfile.

| Command | What it does |
| --- | --- |
| `corepack enable` | Enable Corepack once on the machine. |
| `pnpm install --frozen-lockfile` | Install from `pnpm-lock.yaml`. In a local Git clone, `prepare` installs the pre-commit hook. It skips CI and directories without `.git`. |
| `pnpm check` | Check pins, validate the environment schema, check non-JS comments with `scripts/rules/comments.mjs`, run Biome and ESLint, typecheck all workspaces through Turbo, then run Dependency Cruiser. |
| `pnpm test` | Run `tests/**/*.test.mjs`, ESLint tool tests, then workspace tests through Turbo. |
| `pnpm build` | Build the web app. |
| `pnpm acceptance` | Clone committed HEAD and run frozen install, hook check, check, test, build, and Docker build. Uncommitted changes are not tested. |
| `pnpm dev` | Start the Next app at `http://127.0.0.1:3000`. |
| `pnpm token:new -- --name <name>` | Mint a push token locally. |
| `pnpm env:check` | Validate and load variables from `.env.schema` with Varlock. |
| `pnpm env:digest` | Inspect configured variable lengths and digest prefixes without printing secrets. |
| `pnpm vendor:agent-sources` | Shallow-clone the pinned Next.js source for agent reference. Not part of checks. |
| `pnpm compose:up` / `pnpm compose:down` | Start or stop the local Compose stack. |

Before handing off code, run `pnpm check` and `pnpm test`. Run `pnpm build` when a change can affect the web app or its Docker image.

## Workspaces

- `apps/web` is the Next.js 16 catalog and server. Keep its routes and UI inside this app.
- `apps/cli` is the private `@hosti/cli` workspace package. Its entry is `src/index.ts`; the rest of its code lives in `src/delivery`.
- `packages/bundles` is `@hosti/bundles`, the Effect-backed bundle operations capability.
- `packages/shared` is `@hosti/shared`, the shared public package. Export through `src/index.ts`.
- `packages/catalog` is `@hosti/catalog`, the Effect-backed SQLite catalog. Export through `src/index.ts`.
- `packages/identity` is `@hosti/identity`, the Effect-backed identity and authentication capability. Export through `src/index.ts`.
- `packages/storage` is `@hosti/storage`, the Effect-backed bundle storage capability. Export through `src/index.ts`.
- `packages/serving` is `@hosti/serving`, the Effect-backed bundle-serving capability.
- Every workspace keeps its tests directly in `src/tests/`, next to the code they test. Web stylesheets live in `apps/web/src/app/_styles`.
- A package's `src/` holds only `index.ts`, subject folders such as `packages/storage/src/archive/`, `adapters/`, and `tests/`. Do not add loose root files, `utils`/`helpers`/`misc`, or mechanism-named files and folders such as `types`, `errors`, or `internal`. Keep package-private modules in their subject folder and out of `src/index.ts`, and add each one to `PACKAGE_PRIVATE_MODULES` in `.dependency-cruiser.cjs`. `tests/package-private-modules.test.mjs` fails when a module that `src/index.ts` does not re-export is in neither that list nor its `TEST_VISIBLE_MODULES` list.
- Platform, SQL, and driver imports such as `@effect/platform-node` belong in `src/adapters/`. Package tests take the Node platform layers from `src/adapters/tests/node-platform.test-support.ts`.
- Declare workspace dependencies by package name and use `workspace:<exact version>`. Do not import another workspace through a relative path.
- Do not change `.dependency-cruiser.cjs` rules as part of routine feature work. The one exception is adding a new package-private module to `PACKAGE_PRIVATE_MODULES`. Moving a module from `PACKAGE_PRIVATE_MODULES` to `TEST_VISIBLE_MODULES` lets tests import it directly and weakens `tests-do-not-import-package-internals`, so it needs the repo owner's approval in the pull request.

## Layers inside apps/web

- `src/app` is delivery. It owns Next routes, pages, and React UI. A route is an entry point: it reads HTTP or Next inputs, applies auth/HTTP glue, calls a use-case, and maps the result to a response or page.
- `src/use-cases` holds one `Effect.fn` per product action. Use-cases compose public `@hosti/*` package operations and return typed failures. They do not import Next, `Request`/`Response`, `src/server`, or another use-case. Put shared behavior in a `@hosti/*` package.
- `src/server` holds Node layers, HTTP glue, `runtime.ts`, and the single `ManagedRuntime`. It has no domain adapters. Server glue calls public `@hosti/*` operations through the runtime.
- Delivery calls use-cases through `src/app/_http/run-use-case.ts`, which is the only app file that may import `runtime.ts`. Do not run Effects from a route or page. Delivery may import `server/auth/admin.ts`, `server/auth/cookie.ts`, `server/config.ts`, `server/api-responses.ts`, `server/errors.ts`, and `server/serving/**` for Next, HTTP, configuration, and Node serving glue. It may import `@hosti/*` exports directly for constants and pure helpers.
- Delivery must not import domain operations from `src/server`. Product actions go through use-cases. Serving, auth, HTTP, and Node glue may call public `@hosti/*` operations through `runtime.ts`.
- Web tests seed state through `apps/web/src/tests/support.ts`. They may import only `src/server/runtime.ts`, `config.ts`, `auth/config.ts`, and `auth/cookie.ts` directly; Dependency Cruiser enforces this allowlist with `web-tests-import-only-server-test-glue`.

`.dependency-cruiser.cjs` holds the app layer rules and takes the workspace and package rules from `scripts/rules/workspace-layout.cjs`. The app layer rules are written with `app` as the web delivery layer and `src/delivery` as the CLI's. Dependency Cruiser enforces `use-cases-do-not-import-outer-layers`, `use-cases-do-not-import-use-cases`, `server-does-not-import-delivery`, `delivery-does-not-import-server` (except the delivery glue listed above), `delivery-reaches-domain-through-use-cases`, `web-tests-import-only-server-test-glue`, `tests-live-in-tests-dir`, `tests-do-not-import-package-internals`, `app-code-in-layers`, `package-root-files`, `adapter-imports-only-in-adapters`, and `no-ownerless-files`. See [CHECKS.md](./CHECKS.md) for the full list.

## Pins and install policy

Pin every dependency in the root and workspace manifests to an exact version or a full Git commit SHA. The `pins` check (`scripts/rules/pins.mjs`) enforces this and rejects `workspace:*`. `packageManager` must stay exact. pnpm writes exact versions and `workspace:<exact version>` through `pnpm-workspace.yaml`.

Do not upgrade a dependency as part of unrelated work. Ask before adding, removing, or changing a dependency, Node, pnpm, or Turbo.

`pnpm-workspace.yaml` holds the install policy. `minimumReleaseAge: 1440` refuses versions published less than one day ago. If a pinned version is too new, wait or ask before adding an exact-version `minimumReleaseAgeExclude` entry. `allowBuilds` names every dependency with an install script. Keep approvals explicit: `better-sqlite3` is enabled for the native SQLite binding, and `esbuild` for Vitest's platform binary. `@swc/core` is denied because its script only adds a wasm fallback; its native binary is optional. `lefthook` is disabled because hook setup runs explicitly. Review any new build script before approving it. `packageExtensions` gives `eslint` the `@typescript-eslint/parser` that `eslint.config.mjs` loads, with its own TypeScript 6.0.3.

## Hooks

Lefthook runs `pnpm check`, then `pnpm test` before each commit. Fix failures. Never bypass the hook with `--no-verify`, `git commit -n`, `LEFTHOOK=0`, or `core.hooksPath`. The command policy blocks bypass attempts in Pi and Claude Code hook configurations. Do not weaken that policy.

## Effect

Before editing Effect code, read `effect/AGENTS.md` and the docs under `effect/ai-docs/` in an installed workspace copy, such as `packages/storage/node_modules/effect/AGENTS.md`. pnpm may not install `effect` at the repo root. Read `.agent_sources/github.com/Effect-TS/effect` for source examples; run `pnpm vendor:agent-sources` if that mirror is missing. Follow `.agents/skills/add-an-effect-module/SKILL.md` when adding a module.

Effect packages live under `packages/` and declare `effect`. They use TypeScript 7.0.2 patched by `@effect/tsgo` 0.45.0. Root `prepare` runs `effect-tsgo patch` before hook setup. Keep `effect`, `@effect/vitest`, and any other `@effect/*` runtime package on the same exact version. Never lower an Effect diagnostic below `error` to make a change pass.

Every workspace package, `apps/web` included, pins TypeScript 7.0.2. pnpm links them all to one copy, which `prepare` patches, so every `tsc` run inherits the Effect diagnostics from `tsconfig.base.json`. That file holds the compiler flags, the Effect diagnostic severities, and the target, libraries, and Bundler module settings. Next.js 16.3.6 runs that compiler as a CLI (`experimental.useTypeScriptCli`, on by default), so `next build` type-checks with TypeScript 7.

- `apps/web/tsconfig.json` sets `@effect/language-service` to `"diagnostics": false` in its `plugins`, because React pages and route handlers use `async`, `Date`, and Node built-ins. The main web pass still runs every strict flag from the base.
- `apps/web/tsconfig.effect.json` runs the same compiler with the full Effect diagnostics on `src/use-cases/**` and every file those import. Keep `src/app`, React, and route handlers out of that project.
- `apps/cli/tsconfig.json` turns the Effect diagnostics off the same way, because the CLI is plain Node code, not Effect. `packages/shared` passes them unchanged and keeps them on.
- Never turn an Effect diagnostic off in `tsconfig.base.json` or in an Effect package.

Dependency Cruiser uses SWC to parse TypeScript 7, and ESLint reads TypeScript through a parser on TypeScript 6.0.3. The local ESLint rules live in `scripts/rules`.

`next-env.d.ts` is generated by Next and ignored by Git, as the Next.js 16 docs advise. `next build` and `next dev` write different versions of it.

## Environment

`.env.schema` is the source of truth for environment variables read by the apps. `pnpm env:check` validates and loads them; set secrets in your shell or an ignored local env file. The owner password and signing secret stay optional in the schema, but the app refuses admin pages until both are set. Never commit secrets. `.env`, `.env.local`, and `.env.*.local` are ignored. `HOSTI_PUBLIC_URL` should be the exact public HTTPS origin in a deployment. Use `pnpm env:digest` to inspect the configured environment without printing secret values. See README.md for deployment details.

Do not run a command that opens or migrates `data/hosti.db` unless you have checked whether the database needs a backup. See the current [STATUS.md](./STATUS.md) before database work.

## Single-writer handover

Acquire the exclusive data-volume writer lease before database initialization, migrations,
catalog repair, or file mutation. Never steal a lease or infer ownership from health alone.
Read-only startup must not create schema, change journal mode, migrate, repair data, or run jobs.
Fence-on must deny new mutations, drain admitted work, and close every writable handle before
reporting `drained: true`. This includes token bookkeeping, grants, uploads, and retention.
All mutation boundaries must return HTTP 503 with `Retry-After` while fenced.

Keep startup migrations and new writes readable by the previous version. Prefer additive
schema changes. Do not remove, rename, or reinterpret fields that version reads. Extend the
previous-version compatibility test whenever the schema or stored write shape changes.
Keep a real previous-version reader fixture, not a copy generated from the current schema.
A failing compatibility test blocks automatic handover. Require a separately reviewed plan
for incompatible changes. Never restore an old backup over writes made by the new writer.

## Safe without asking

- Make code changes that keep the configured checks and tests green.
- Add or improve tests without changing existing assertions.
- Fix documentation that does not change product policy.
- Tighten a check without reducing its coverage.

## Ask the owner first

- Add, remove, or upgrade dependencies, Node, pnpm, or Turbo.
- Change product behavior, authentication, sharing, retention, data migration, or secret handling.
- Change `.dependency-cruiser.cjs`, Biome or ESLint rules, TypeScript compiler settings, hook policy, or CI gates in a way that weakens enforcement.
- Delete tests or data, run a database migration, commit, push, publish, or change branches.
