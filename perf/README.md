# Performance tests (spec §15)

k6 scripts for the four §15 performance targets. Results and the test plan are in
[`docs/operations/PERFORMANCE_TEST_PLAN.md`](../docs/operations/PERFORMANCE_TEST_PLAN.md).

| Script                 | Target (§15)                                         | Threshold encoded                                                                                                                                               |
| ---------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pos-complete-sale.js` | POS complete-sale p95 ≤ 1.5 s at 12 concurrent tills | `pos_complete_ms p(95)<=1500`, every completion succeeds                                                                                                        |
| `checkout.js`          | Checkout 50 req/s                                    | 50 checkouts/s offered (open model); ≥ 95 % succeed per second, ≤ 1 % dropped, `checkout_ms p(95)<=2000` [ASM]                                                  |
| `rpl-run.js`           | Replenishment run, 4 stores × 5k SKUs < 2 min        | `rpl_run_ms max<120000`                                                                                                                                         |
| `dashboard.js`         | Morning dashboard < 3 s                              | `dashboard_live_ms` and `dashboard_snapshot_ms`: `p(95)<3000` and `max<3000`, `source` checked; skipped (passes, with a warning) while the endpoint returns 404 |

## Prerequisites

- k6 (`brew install k6`).
- Node 22, `pnpm install`, `pnpm build:packages`, and a built API: `pnpm --filter @enzi/api build`.
- A dedicated PostgreSQL database, migrated: `DATABASE_URL=... node tools/migrate.mjs up`.
  Never point the seed at a shared or production database: it creates its own organisation, users and stock.

## 1. Shared environment

The seed issues the tokens the k6 scripts use, so the API under test must have the same secrets.

```sh
export DATABASE_URL=postgres://enzi:enzi_dev_pw@localhost:5433/enzi_perf
export JWT_SECRET=dev-perf-jwt-secret-0123456789abcdef0123456789     # development value; the seed's default
export DATA_ENCRYPTION_KEY=$(node -e "console.log(Buffer.alloc(32,7).toString('base64'))")
```

## 2. Start the API (HTTP) and a worker (jobs and outbox), as deployed

```sh
cd apps/api
NODE_ENV=staging PROCESS_ROLE=api    API_PORT=3100 node dist/main.js &
NODE_ENV=staging PROCESS_ROLE=worker API_PORT=3101 node dist/main.js &
```

## 3. Seed the dataset

```sh
cd apps/api
node --experimental-strip-types ../../perf/seed.ts      # about 20 s locally
```

The seed boots the app in-process from `apps/api/dist` and works through the HTTP API like the e2e helpers in
`apps/api/test/support`. It creates 1 entity, 1 warehouse, 4 stores, 12 registers (each with an enrolled device, a
staff user and an open session), 100 styles × 10 colours × 5 sizes = 5,000 SKUs with approved retail and member
prices and a 5 % / 18 % HSN rule, stock at the warehouse and stores, min 2 / max 6 norms at every store
(20,000 positions), and 60 signed-in storefront customers. It writes `perf/.data/fixture.json` (git-ignored).
Staff tokens last 8 hours (`ACCESS_TOKEN_TTL_SECONDS`): reseed after that.
Each seed run creates a new, separate dataset. The scripts use the latest one.

## 4. Run

```sh
cd perf
k6 run pos-complete-sale.js        # DURATION=3m  THINK=0 (seconds between sales per till)
k6 run checkout.js                 # RATE=50 DURATION=1m
k6 run rpl-run.js                  # RUNS=3
k6 run dashboard.js                # DURATION=1m per mode (live, then snapshot); DATE=YYYY-MM-DD (default yesterday IST)
```

Common: `-e BASE_URL=https://staging.example` (without `/api/v1`), `-e FIXTURE=path/to/fixture.json`.
k6 exits non-zero when a threshold fails, so the scripts can gate a pipeline.

Order matters a little: run POS first if you want the replenishment ranking to see recent store sales.
