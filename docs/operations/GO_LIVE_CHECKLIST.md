# Go-live checklist (M5 readiness → G3 → M6)

Spec §14.3 (M5 Readiness, M6 Go-live and hypercare) and §15. Each line needs an owner, a date and evidence (a link
or file) before G3 sign-off. "Built" means the software support exists in this repository; the business or
infrastructure action is still required.

## A. Software readiness (repository)

| #   | Item                                                                                                          | Status | Evidence                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------- |
| A1  | All acceptance criteria AC-01 … AC-48 have automated tests, except AC-48, which is a drill                    | Built  | `apps/api/test/*.e2e.test.ts` (test names carry the AC id); front-end tests in `apps/*/src/**/*.test.tsx` |
| A2  | Data-integrity suite (ledger = balances, journals balance, gap-free numbering under 100 parallel allocations) | Built  | `apps/api/test/data-integrity.e2e.test.ts`                                                                |
| A3  | Performance tests (§15) with thresholds                                                                       | Built  | `perf/`, `docs/operations/PERFORMANCE_TEST_PLAN.md`                                                       |
| A4  | Security review against §13                                                                                   | Built  | `docs/operations/SECURITY_REVIEW.md`                                                                      |
| A5  | DR restore drill script and runbook                                                                           | Built  | `tools/dr/restore-drill.sh`, `docs/operations/DR_RUNBOOK.md`                                              |
| A6  | CI green on `main` (format, lint + module boundaries, typecheck, tests on PostgreSQL 16)                      | Built  | GitHub Actions `ci`                                                                                       |
| A7  | Cut-over data loader (CSV templates, dry run, error reports, idempotent re-runs, reconciliation) and runbook  | Built  | `tools/cutover/`, `docs/operations/CUTOVER_RUNBOOK.md`, `apps/api/test/cutover.e2e.test.ts`               |

## B. Gate checks to run on staging (owner: IT)

| #   | Item                                                                                                            | Pass criterion                                                                                                                                                                                                                                                                                      |
| --- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | Performance run on staging-sized hardware                                                                       | POS complete-sale p95 ≤ 1.5 s at 12 tills; checkout 50 req/s; RPL 4 × 5k SKUs < 2 min; dashboard < 3 s                                                                                                                                                                                              |
| B2  | DR drill from a PITR snapshot (AC-48)                                                                           | `restore-drill.sh` passes: RPO ≤ 5 min, RTO ≤ 2 h (or the OD-29 decision)                                                                                                                                                                                                                           |
| B3  | External pen test and DAST (OWASP ZAP)                                                                          | No open high or critical findings                                                                                                                                                                                                                                                                   |
| B4  | Dependency audit                                                                                                | No high or critical advisories in production dependencies                                                                                                                                                                                                                                           |
| B5  | Accessibility (WCAG 2.1 AA) on POS and storefront                                                               | axe clean, plus a manual check                                                                                                                                                                                                                                                                      |
| B6  | Cut-over rehearsal ×2: masters (styles, prices, suppliers), in-flight POs, open stock (`CUTOVER_RUNBOOK.md` §4) | Reconciled counts and values signed by Finance                                                                                                                                                                                                                                                      |
| B7  | Playwright golden workflows §6.2–6.16 nightly on staging                                                        | Green for 5 consecutive nights                                                                                                                                                                                                                                                                      |
| B8  | Security settings (SECURITY_REVIEW remediation)                                                                 | Runtime uses `enzi_app` via `APP_DATABASE_URL` (`db/roles/app-role.sql`); `TRUST_PROXY` set to the LB hop count; own `DATA_ENCRYPTION_KEYS`; `ALLOW_SANDBOX_ADAPTERS` unset in production; CSP and HSTS headers sent by the static host; WAF rate limits on `/commerce/*`, `/auth/*`, `/webhooks/*` |

## C. Business readiness (owners: Founder, Ops, Finance, HR)

| #   | Item                                                                                                                                                                                                                                                | Owner               |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| C1  | UAT scenarios from each `[OWN]` requirement executed and signed                                                                                                                                                                                     | Business owners     |
| C2  | Training delivered (Back Office, Store, Field), DQ 12.4                                                                                                                                                                                             | IT team             |
| C3  | Store hardware installed; tills and handhelds enrolled (`POST /admin/devices`); printers and drawers tested                                                                                                                                         | IT + Store managers |
| C4  | Opening stock allocated to stores (RPL opening allocation)                                                                                                                                                                                          | Merchandising       |
| C5  | Price lists approved (maker-checker)                                                                                                                                                                                                                | Founder             |
| C6  | WhatsApp message templates approved by the BSP                                                                                                                                                                                                      | Marketing           |
| C7  | Number series created per GSTIN: POS invoice, credit note, `ECOM_INVOICE`, `TRANSFER_INVOICE`                                                                                                                                                       | Finance             |
| C8  | Open decisions with provider impact closed: payment gateway (OD-22), card terminals (OD-23), courier (OD-24), WhatsApp BSP and e-mail (OD-25), GST invoice content and e-invoice / e-way bill applicability (OD-30); production adapters configured | Founder / IT        |
| C9  | Report-pack recipients confirmed (OD-49)                                                                                                                                                                                                            | Founder             |
| C10 | Recovery targets confirmed (OD-29)                                                                                                                                                                                                                  | Founder / IT        |

## D. Cut-over (M6 day 0)

1. Freeze master-data changes in the old tools at T-48 h; take the final extracts.
2. Load masters, in-flight POs and open stock with `tools/cutover` and reconcile counts and values, following
   `CUTOVER_RUNBOOK.md` §5 (production load).
3. Finance opens the first period and checks the opening trial balance.
4. Open the POS sessions in the pilot store first; make one live sale and one return; check the tax document, the journal and the stock movement.
5. Open the remaining stores and switch on the storefront.
6. Turn on schedulers: outbox, GST provider queue, report packs, retention purge, exception escalation.

## E. Hypercare (4 weeks)

- Daily defect triage, with severity defined as Sev-1 = sales or invoicing blocked.
- Watch daily: unposted FIN events (`fin.unposted_event`), CTL open exceptions, outbox backlog, GST queue failures, and the nightly ledger and numbering-gap checks.
- **Exit criterion (§14.3):** the go-live checklist is complete and no Sev-1 has been open for 5 consecutive days.

## Sign-off (G3)

| Role       | Name | Date | Decision |
| ---------- | ---- | ---- | -------- |
| Founder    |      |      |          |
| Finance    |      |      |          |
| IT         |      |      |          |
| Operations |      |      |          |
