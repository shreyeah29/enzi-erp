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

## Database roles in deployed environments

Locally, one role (`enzi`) runs both the migrations and the API, and nothing below is needed. Staging and production
use two roles (SECURITY_REVIEW M3), created by `db/roles/app-role.sql`:

| Role         | Used by                              | Rights                                                                                                        |
| ------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `enzi_owner` | `tools/migrate.mjs` (`DATABASE_URL`) | Owns every schema, table and function                                                                         |
| `enzi_app`   | API and worker (`APP_DATABASE_URL`)  | SELECT/INSERT/UPDATE/DELETE; only SELECT/INSERT on the audit log and ledgers; no TRUNCATE, no trigger control |

```bash
# once per database, as the RDS master user (needs CREATEROLE); re-run after a migration adds a schema
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v owner_password="$ENZI_OWNER_PASSWORD" \
     -v app_password="$ENZI_APP_PASSWORD" -v current_owner=enzi -f db/roles/app-role.sql
```

Then run migrations with `DATABASE_URL=postgres://enzi_owner:…` and the API with
`APP_DATABASE_URL=postgres://enzi_app:…` (it falls back to `DATABASE_URL` when unset). Because `enzi_app` owns
nothing, it cannot `ALTER TABLE … DISABLE TRIGGER` on the append-only tables.

## Security settings (deployed environments)

| Variable                                          | Purpose                                                                                                                                                                                                                                                         |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_DATABASE_URL`                                | Runtime connection as `enzi_app` (above)                                                                                                                                                                                                                        |
| `TRUST_PROXY`                                     | Express `trust proxy` (`false`, `true`, a hop count, or subnets). Set it to the load balancer hop count so `req.ip` is the client for rate limits and the audit log                                                                                             |
| `RATE_LIMIT_ENABLED`                              | Login, refresh, OTP, checkout and webhook rate limits. On by default; off by default only when `NODE_ENV=test`                                                                                                                                                  |
| `DATA_ENCRYPTION_KEYS` / `DATA_ENCRYPTION_KEY_ID` | Keyring for RESTRICTED columns, `kid:base64,kid2:base64`, and the key id new ciphertext uses. `DATA_ENCRYPTION_KEY` remains required: it reads legacy `v1` values                                                                                               |
| `ALLOW_SANDBOX_ADAPTERS`                          | With `NODE_ENV=production` the API refuses to start while fake or local adapters are bound (payment, courier, disk storage, virus scan, messaging) unless this is `true` (sandbox or staging deployments only)                                                  |
| `AUTH_COOKIE_SECURE`                              | `Secure` flag on the refresh-token cookies (`enzi_rt`, `enzi_crt`). On by default; off by default only when `NODE_ENV` is `development` or `test` (plain-http local set-ups). `CUSTOMER_REFRESH_TOKEN_TTL_DAYS` (default 30) sets the storefront session length |

The `.env.example` values of `JWT_SECRET` and `DATA_ENCRYPTION_KEY` are refused when `NODE_ENV` is `staging` or
`production`.
