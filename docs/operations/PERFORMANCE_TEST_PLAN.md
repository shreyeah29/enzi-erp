# Performance test plan (M5, spec §15)

## Scope and targets

| #   | Target (spec §15)                                    | Script                      | Pass rule                                                                                                                                |
| --- | ---------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | POS complete-sale p95 ≤ 1.5 s at 12 concurrent tills | `perf/pos-complete-sale.js` | p95 of `POST /store/pos/sales/{id}/complete` ≤ 1,500 ms; 100 % of completions succeed                                                    |
| P2  | Checkout 50 req/s                                    | `perf/checkout.js`          | 50 checkouts/s offered for 1 min (constant arrival rate); ≥ 47.5/s succeed; ≤ 1 % dropped; p95 ≤ 2 s [ASM]                               |
| P3  | Replenishment run, 4 stores × 5k SKUs < 2 min        | `perf/rpl-run.js`           | every `POST /admin/rpl/replenishment-runs` < 120 s                                                                                       |
| P4  | Morning dashboard < 3 s                              | `perf/dashboard.js`         | p95 and max of `GET /admin/ctl/dashboard/morning?date&legalEntityId&live` < 3 s at 5 concurrent leadership users, live and snapshot each |

[ASM] §15 gives only the rate for checkout. The latency bound and the error budget are our assumption, so that a
backlog or failures cannot count as "sustaining" 50/s.

How to run: [`perf/README.md`](../../perf/README.md).

## Workload model

- **P1:** 12 virtual users, one per till (3 tills in each of 4 stores). Each has its own register, enrolled device,
  staff user and open session. Each sale is cart → 1–3 scanned lines → exact cash tender → online completion, with no
  think time. This is a stress model: a real till rings about one sale a minute, and here each till rings several
  per second. Completion takes the store's gap-free GST invoice number, so the 3 tills of a store contend for one
  series, as in production.
- **P2:** open model. 50 new checkouts start each second, whatever the response time. Each is a signed-in
  customer's cart (1–2 lines) followed by checkout: pricing, tax, warehouse reservation and a gateway order. The
  cart call is extra load, so the server takes about 100 req/s.
- **P3:** 1 merchandiser, 3 sequential runs (each supersedes the last). The data is 4 stores × 5,000 SKUs = 20,000
  norm positions. Stock is spread so that about 3 in 7 positions are at or below min, which gives 9,500 proposal
  lines with reason traces.
- **P4:** 5 users with the Founder role, each loading the dashboard every 1–2 s for the seeded legal entity, in two
  1-minute scenarios. **Live** uses `?date=<yesterday IST>&legalEntityId=…&live=true`, computed on request.
  **Snapshot** uses `?legalEntityId=…`, which reads the 06:30 snapshot. Before the snapshot scenario, `setup()` runs
  the `ctl.morning_snapshot` job through `POST /admin/integration/jobs/ctl.morning_snapshot/run` as IT Admin. Every
  response's `source` field is checked, so a silent fall-back from snapshot to live fails the run.

Dataset (`perf/seed.ts`): 1 IN entity, 1 warehouse, 4 stores, 12 tills, 100 styles × 10 colours × 5 sizes = 5,000
SKUs with approved prices and tax, about 20,000 stock receipts, 20,000 norms, and 60 storefront customers. This is
the §15 synthetic dataset scaled to the replenishment target. The spec's 2 seasons, 20 suppliers and 500 customers
do not affect these four paths.

## Environments and the gate

**Local numbers are indicative only. Staging is the gate.** The M5 sign-off needs a run of all four scripts against
staging: the production-sized API instance, separate API and worker processes, and the managed PostgreSQL. The
staging run should use a dataset seeded there and have at least a day's worth of idempotency keys and sales in the
tables. Record those results in a new section below.

Local runs share one laptop between k6, the API, the worker and PostgreSQL, so they flatter network latency and
understate contention for CPU.

## Results: local run, 2026-12-04

Environment: Apple M2 (8 cores, 8 GB), macOS, PostgreSQL 16.14 (Homebrew), Node 22.17, k6 2.4.0. One API process
(`PROCESS_ROLE=api`, pg pool of 10) and one worker process (`PROCESS_ROLE=worker`), both `NODE_ENV=staging`. The
database was `enzi_perf`, migrated to 0026, and also held earlier test data.

### Before the fix (migrations 0001–0023)

| #          | Result                                                                                                                                                   | Target     | Verdict             |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------- |
| P1 (3 min) | complete p95 **126 ms** (median 67 ms, max 469 ms). 9,914 sales, 100 % ok. Throughput fell from 102 sales/s in a 20 s smoke run to 55 sales/s over 3 min | ≤ 1,500 ms | pass, but degrading |
| P2 (1 min) | **45.9 checkouts/s** succeeded. 142 iterations dropped. checkout p95 **2.81 s**                                                                          | 50/s       | **fail**            |

### Cause and fix (migration 0026)

The k6 runs got slower as the tables grew. `pg_stat_user_tables` showed that 2.1 billion tuples had been read by
sequential scans on `intg.idempotency_key`, and 300 million on `pim.price_list_item`.

1. **`intg.idempotency_key`:** the idempotency interceptor runs
   `DELETE … WHERE created_at < now() - interval '24 hours'` on every keyed write, and `created_at` had no index.
   At 65k keys this was a 163 ms sequential scan on every POS write and every checkout. The cost grows through the
   business day. With the index `idempotency_key_created_at` it takes **0.05 ms**.
2. **`pim.price_list_item`:** the price-in-force lookup's `sku_id = … OR style_colour_id = …` scanned the whole price
   list. Two partial indexes, `price_list_item_sku` and `price_list_item_style_colour`, turn it into a bitmap OR:
   0.9 ms down to 0.3 ms at 6k rows, and it no longer grows with the size of the price list.

Both are in `db/migrations/0026_perf_indexes.sql`. They are idempotent and index-only, with no code change.

### After the fix (migrations 0001–0026)

| #                                 | Result                                                                                                                                     | Target     | Verdict       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | ------------- |
| P1 (3 min, 12 tills)              | complete p95 **120 ms** (median 44 ms, p90 77 ms, max 469 ms). Whole sale p95 305 ms. **15,419 sales, 100 % ok**, 86 sales/s sustained     | ≤ 1,500 ms | **pass**      |
| P2 (1 min, 50/s)                  | **50.0 checkouts/s** (3,000 of 3,000 ok, 0 dropped). checkout p95 **14 ms** (median 9 ms, max 199 ms)                                      | 50/s       | **pass**      |
| P2 headroom (30 s, 150/s offered) | about 84 checkouts/s ok with 0 errors. The rest were dropped because the single API process (pool of 10) saturated, and p95 rose to 2.85 s | —          | informational |
| P3 (3 runs)                       | **1.24–2.10 s** per run (median 1.6 s). Each run evaluated 20,000 positions and stored 9,500 lines                                         | < 120 s    | **pass**      |
| P4 (see below)                    | live p95 **403 ms**, snapshot p95 **16 ms**. Details in the next section                                                                   | < 3 s      | **pass**      |

The sequential-scan counters on both tables stayed flat during the post-fix runs.

### Morning dashboard (P4), local run, 2026-12-05 00:04 IST

These runs were on the branch rebased onto CTL (migrations 0001–0026), with a fresh seed. Before the dashboard ran,
1 minute of POS (7,045 sales) and 2 minutes of checkout were run, so the business date 2026-12-04 has store and
online sales for the seeded entity.

| Mode (5 VUs, 1 min each)                                        | p95        | median | max    | Requests ok | Verdict  |
| --------------------------------------------------------------- | ---------- | ------ | ------ | ----------- | -------- |
| Live (`date=2026-12-04&legalEntityId=…&live=true`)              | **403 ms** | 190 ms | 523 ms | 100 %       | **pass** |
| Snapshot (`legalEntityId=…`; every response `source: snapshot`) | **16 ms**  | 4 ms   | 48 ms  | 100 %       | **pass** |

Also measured (informational):

- **Group-wide live**, with no `legalEntityId` (the Founder's default view): 1.10 s cold, then about 0.21 s,
  measured with single curl requests.
- **The `ctl.morning_snapshot` job:** 13–15 s. The job snapshots the group and every legal entity with an active
  location, and the perf database holds 92 of them, left over from earlier e2e and seed runs. Production has 3
  entities, so this is pessimistic. It is a 06:30 batch job and is not user-facing.

### Checkout while the worker drains a POS backlog (informational)

Running checkout straight after the 1-minute POS run, while the worker delivered about 27,000 pending event
deliveries (FIN postings, CRM points and so on), gave 47.6 checkouts/s and a checkout p95 of 2.5 s, which fails the
[ASM] latency bound. A second run a minute later passed: 50.0/s, 0 dropped, p95 285 ms. Both processes share one
PostgreSQL. See F6.

## Findings and follow-ups

- **F1 (fixed, 0026):** the idempotency cleanup scanned the whole table, and the price lookup scanned the whole price
  list. Details above.
- **F2:** the 24-hour idempotency cleanup still runs inside every keyed request. It is cheap now, but it belongs in a
  scheduled job. Suggested as a platform follow-up.
- **F3:** `PUT /admin/rpl/stock-norms` accepts 5,000 items in its schema. The default 100 kB JSON body limit rejects
  more than about 1,300 items, and the rejection surfaces as a **500 `INTERNAL_ERROR`** instead of 413. Either raise
  the body limit for bulk routes or lower the schema maximum, and map `PayloadTooLargeError` to 413. The seed sends
  norms in batches of 1,000.
- **F4:** the API's pg pool is fixed at 10 connections (`createPool`). That was the ceiling in the checkout headroom
  run. Make it configurable before sizing staging and production.
- **F5:** the replenishment run returns every proposal line with its reason trace in the response, about 10 MB for
  9,500 lines. It is fast, but the Back Office should page lines (`GET …/replenishment-runs/{id}` with a query)
  instead of relying on the POST response.
- **F6:** a burst of POS sales leaves a large outbox backlog. While the worker drains it, storefront checkout latency
  rises about 20× (p95 14 ms to 285 ms–2.5 s on this laptop). On staging, run P1 and P2 at the same time, as a
  store-opening plus online-peak mix, and size the worker's concurrency and the DB for that mix.
- **P4:** passes locally. Rerun on staging with production-like data volumes and the 3 real legal entities.
