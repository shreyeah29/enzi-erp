# ENZI ERP

ERP for an Indian apparel and athleisure brand. It runs design and sourcing, production and quality, import
logistics, warehouse and inventory, stores (POS), online orders, loyalty, returns, replenishment, customer service,
HR, and finance with GST.

## What is in the repository

| Path                                           | What it is                                                                                                                                                                                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api`                                     | NestJS modular monolith on PostgreSQL 16 (no ORM). `src/platform` holds the cross-cutting services: IAM, audit, outbox, approvals, numbering, files, messaging, jobs and rate limiting. `src/modules/<code>` holds one folder per business module. |
| `apps/backoffice`                              | Back Office web app for head office (React, Vite, Mantine). Dev port 5173.                                                                                                                                                                         |
| `apps/field`                                   | ENZI Field PWA for inspectors, production staff and travel: inspections, production updates, trips, claims, punch. Port 5174.                                                                                                                      |
| `apps/store`                                   | ENZI Store PWA for tills and handhelds: PIN sign-in, sell, returns, session close, stock and WMS tasks. Port 5175.                                                                                                                                 |
| `apps/storefront`                              | ENZI Commerce web store on the Commerce API. Port 5176.                                                                                                                                                                                            |
| `packages/contracts`, `packages/domain-kernel` | Shared types and domain primitives (money, quantities, IDs, state machines).                                                                                                                                                                       |
| `db/migrations`                                | Ordered, checksummed SQL migrations (`node tools/migrate.mjs up`).                                                                                                                                                                                 |
| `perf/`                                        | k6 performance scripts and the dataset seed (spec §15).                                                                                                                                                                                            |
| `tools/dr/restore-drill.sh`                    | Restore drill that measures RPO and RTO (AC-48).                                                                                                                                                                                                   |
| `docs/engineering`                             | Local set-up, coding standards, module guide, ADRs.                                                                                                                                                                                                |
| `docs/operations`                              | Security review, performance plan and results, DR runbook, go-live checklist.                                                                                                                                                                      |

## Business modules (`apps/api/src/modules`)

| Code | Module                                                  | Code | Module                                                      |
| ---- | ------------------------------------------------------- | ---- | ----------------------------------------------------------- |
| PIM  | Products, size and colour matrices, prices, tax masters | POS  | Store sales, tenders, sessions, returns and exchanges       |
| DEV  | Tech packs, measurements, BOM, samples                  | OMS  | Commerce API, checkout, payments, fulfilment, couriers      |
| SRC  | Suppliers, contracts, purchase orders                   | RTN  | Online and store returns, store credit                      |
| PRD  | Production milestones, progress, penalties              | CRM  | Customers, consent, membership, points, tiers               |
| QA   | Sampling plans, inspections, release                    | RPL  | Stock norms, opening allocation, replenishment runs         |
| LGX  | Shipments, customs, landed cost                         | CS   | Customer-service cases                                      |
| WMS  | Bins, receipts, putaway, picking, packing, dispatch     | HR   | Employees, trips, claims, attendance, payroll inputs        |
| INV  | Stock ledger, balances, transfers, counts, adjustments  | FIN  | Ledger, AP, payments, FX, tax documents, settlements, close |
| CTL  | Exceptions, morning dashboard, KPIs, report packs       |      |                                                             |

Modules talk to each other only through each module's `index.ts`, outbox events, approval handlers and ports. The
boundaries are enforced by dependency-cruiser (`pnpm lint`).

## Quick start

See `docs/engineering/LOCAL_SETUP.md` for the database set-up.

```bash
corepack enable && pnpm install
cp .env.example .env          # local only; never commit .env
pnpm build:packages
pnpm db:migrate
pnpm dev:api                  # http://localhost:3000/api/v1/health
pnpm dev:backoffice           # or dev:field, dev:store, dev:storefront
```

## Quality gates

| Command             | What it checks                                                                        |
| ------------------- | ------------------------------------------------------------------------------------- |
| `pnpm format:check` | Prettier                                                                              |
| `pnpm lint`         | ESLint plus module boundaries                                                         |
| `pnpm typecheck`    | TypeScript across the workspace                                                       |
| `pnpm test`         | API end-to-end tests on a real PostgreSQL (`TEST_DATABASE_URL`), plus front-end tests |

Acceptance criteria AC-01 … AC-47 each have an automated test, named with the AC id. AC-48 is the restore drill.
CI runs all gates, plus a dependency audit and CodeQL.

## Status

Milestones M1–M4 are built. The M5 readiness artefacts are in `docs/operations`. The remaining go-live work
(provider choices, staging runs, UAT, pen test, cut-over) is listed in `docs/operations/GO_LIVE_CHECKLIST.md`.
