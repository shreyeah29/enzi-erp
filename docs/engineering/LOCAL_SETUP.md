# Local set-up

Milestone M0. The stack is described in `docs/ENZI_ERP_MASTER_BUILD_SPECIFICATION.md` §7.

## Prerequisites

- Node 22 (`.nvmrc`) and pnpm 9 (`corepack enable`)
- PostgreSQL 16 on `localhost:5432` (Homebrew `postgresql@16` or Docker `postgres:16`)

## One-time database set-up

Local development only. The password below is not a secret; staging and production credentials live in the
cloud secret store and never in this repository.

```bash
psql -U postgres -h localhost -c "CREATE ROLE enzi LOGIN PASSWORD 'enzi_dev_pw'"
psql -U postgres -h localhost -c "CREATE DATABASE enzi_dev OWNER enzi"
psql -U postgres -h localhost -c "CREATE DATABASE enzi_test OWNER enzi"
```

The bootstrap migration creates extensions. If the `enzi` role is not allowed to, create them once as `postgres`
in both databases: `pgcrypto`, `citext`, `ltree`, `pg_trgm`, `btree_gist`.

## Everyday commands

| Command                                       | What it does                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| `cp .env.example .env`                        | Local configuration (git-ignored)                                                     |
| `pnpm install`                                | Install the workspace                                                                 |
| `pnpm db:migrate` / `pnpm db:status`          | Apply / list SQL migrations in `db/migrations/`                                       |
| `pnpm dev:api`                                | API on http://localhost:3000 (`GET /api/v1/health`)                                   |
| `pnpm dev:backoffice`                         | Back Office on http://localhost:5173 (proxies `/api` to the API)                      |
| `pnpm lint`                                   | ESLint plus module-boundary check (dependency-cruiser)                                |
| `pnpm typecheck` / `pnpm test` / `pnpm build` | As named. API database tests use `TEST_DATABASE_URL` and are skipped when it is unset |

## Repository layout

```
apps/api            NestJS modular monolith. platform/ = cross-cutting; modules/<name>/ = business modules (from M1)
apps/backoffice     React + Vite Back Office
packages/contracts  Zod schemas shared by API and front ends (source of the OpenAPI contract)
packages/domain-kernel  ids (UUIDv7), Result, StateMachine
db/migrations       Forward-only SQL migrations, NNNN_snake_case.sql
tools/migrate.mjs   Migration runner
.github/workflows   ci.yml (runs on every PR), deploy-staging.yml (skeleton, needs cloud set-up)
```
