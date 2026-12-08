# Cut-over runbook: data load, rehearsals and sign-off

Spec §15 ("Migration / cut-over rehearsal: load masters (styles, prices, suppliers), in-flight POs, open stock;
reconcile", two rehearsals before G3), §4.4 in-flight PO capture (OD-46, M2), §14.3 M5/M6 and the go-live checklist
(`GO_LIVE_CHECKLIST.md` B6 and D). The tool is `tools/cutover/`; its end-to-end test is
`apps/api/test/cutover.e2e.test.ts`.

## 1. How the loader works

- **API only.** `node tools/cutover/cli.mjs` reads CSV files and calls the ENZI HTTP API, the same endpoints the Back
  Office uses. It never writes SQL, so every validation, permission check, audit-log entry, event and approval
  applies exactly as in normal use.
- **Dry run by default.** `load` validates the whole file (field rules and references, read through the API), works
  out what is already loaded, and writes nothing. Add `--apply` to load.
- **Error report.** Every rejected row goes to `<entity>.errors.csv` with its line number, natural key and reason. A
  row that fails is not loaded. Rows that belong together (the rows of one style, one PO or one size scale) load
  all-or-nothing, so a bad line holds back its whole unit. With `--strict`, a file with any error loads nothing.
- **Idempotent on natural keys.** Re-running a file skips whatever is already loaded and completes anything a previous
  run left half-done (for example, a price change that was proposed but not yet approved). The natural keys are in
  §2.
- **Load log.** Every run writes `load-log.jsonl` (each unit loaded, skipped, failed or approved), `summary.json` and
  the error files to `--out` (default `cutover-runs/<timestamp>-<command>/`, which git ignores).
- **RESTRICTED data.** Supplier bank account numbers and IBANs are sent only to the bank-details endpoint, which
  stores them encrypted. Reports and logs show only the last four characters.
- **Reconciliation.** `reconcile` reads the same files and compares them with what the system holds (§6).

Exit codes: `0` clean, `1` row errors or reconciliation differences, `2` usage or set-up error.

```bash
export CUTOVER_API_URL=https://<host>/api/v1
export CUTOVER_MAKER_EMAIL=cutover.loader@enzi.example    CUTOVER_MAKER_PASSWORD=...   # or CUTOVER_MAKER_TOKEN
export CUTOVER_APPROVER_EMAIL=<designated approver>        CUTOVER_APPROVER_PASSWORD=... # or CUTOVER_APPROVER_TOKEN
# add CUTOVER_MAKER_TOTP / CUTOVER_APPROVER_TOTP when the account has MFA

node tools/cutover/cli.mjs entities                                  # files and columns
node tools/cutover/cli.mjs load all --dir ./cutover-data             # dry run
node tools/cutover/cli.mjs load all --dir ./cutover-data --apply     # load
node tools/cutover/cli.mjs load prices --dir ./cutover-data --apply  # one entity
node tools/cutover/cli.mjs reconcile --dir ./cutover-data
```

## 2. Files and load order

Templates, each with its headers and two example rows, are in `tools/cutover/templates/`. Copy them, fill them from
the source systems, and keep the file names. `load all` runs them in this order, because each file may refer to what
the files before it create.

| #   | File                | One row is                                     | Natural key (re-run skips)                    | API used                                                                                                 | Approval (approver role)                                  |
| --- | ------------------- | ---------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 1   | `hsn.csv`           | an HSN code with its GST rate rule             | HSN code + rule `effective_from`              | `POST /admin/tax/hsn-codes`, `POST /admin/tax/rate-rules`                                                | `TAX_CONFIG_CHANGE` (External Reviewer)                   |
| 2   | `suppliers.csv`     | a supplier, with optional bank details         | `supplier_code`                               | `POST /admin/src/suppliers/legacy-capture`, `PATCH /admin/src/suppliers/:id`, `PUT …/:id/bank-account`   | `SUPPLIER_BANK_CHANGE` (Finance Controller)               |
| 3   | `size_scales.csv`   | one size of a scale, in sort order             | `scale_code`                                  | `POST /admin/pim/size-scales`                                                                            | none                                                      |
| 4   | `colours.csv`       | a colour                                       | `colour_code`                                 | `POST /admin/pim/colours`                                                                                | none                                                      |
| 5   | `styles.csv`        | a style colour (style columns repeat)          | `style_code`, then style code + `colour_code` | `POST /admin/pim/styles`, `POST /admin/pim/styles/:id/colours` (generates SKUs and ENZI EAN-13 barcodes) | none                                                      |
| 6   | `barcodes.csv`      | an extra barcode already printed on goods      | `barcode`                                     | `POST /admin/pim/skus/:id/barcodes`                                                                      | none                                                      |
| 7   | `prices.csv`        | a retail or member price, style colour or SKU  | list + item + `valid_from` + price            | `POST /admin/pim/price-changes` (one per list and date, up to 2000 lines)                                | `PRICE_CHANGE` (Founder)                                  |
| 8   | `in_flight_pos.csv` | one SKU line of an in-flight PO                | `legacy_po_no`                                | `POST /admin/src/purchase-orders/legacy-capture`                                                         | none by design (OD-46); checked by reconciliation, see §3 |
| 9   | `opening_stock.csv` | stock of one SKU at a location, bin and status | location + bin + SKU + `stock_status`         | `POST /admin/inv/adjustments` with reason `OPENING_STOCK` (one per location, up to 1000 lines)           | `STOCK_ADJUSTMENT` (HO Inventory Controller)              |

Column notes:

- SKUs are always named by `style_code`, `colour_code` and `size_code` (prices: leave `size_code` empty for a
  style-colour price).
- `suppliers.csv`: `status` is `prospect` or `approved`. Bank columns are all-or-nothing (`bank_name`,
  `bank_account_no` and `bank_currency` are required when any is given). An existing active bank account is never
  changed by the loader; change it in the Back Office.
- `styles.csv`: styles load in `draft`. Activation needs images, a retail price and a bulk-approved colourway
  (§5.5.3) and is done in the Back Office after cut-over.
- `in_flight_pos.csv`: finished-goods POs only (enter material POs in the Back Office). `legal_entity_code` defaults
  to `ENZ-SG`; ship-to must be a warehouse; one unit price per style colour; `status` is `approved`, `issued` or
  `in_production`. The supplier's PO number is kept as the ENZI PO number.
- `opening_stock.csv`: `bin_code` empty means the location's default bin. `qty` is whole units; `unit_cost` is in the
  owning entity's currency (INR) and becomes the opening weighted-average cost.

Not loaded by the tool (set them up in the Back Office before the first dry run, then the dry run checks the
references): legal entities, locations, bins, number series, fiscal periods, payment terms, seasons, collections and
categories. **Customers and loyalty balances are not migrated**: the spec has no existing customer base to bring over
(DQ 12.3; ENZI launches its stores and storefront at go-live), so CRM starts empty.

## 3. Accounts and maker-checker

| Account                      | Roles                                                                                                                               | Does                                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Cut-over loader (maker)      | `CUTOVER_LOADER` (migration 0031)                                                                                                   | Creates masters, captures POs, proposes prices, enters bank details, requests stock and tax changes |
| Designated cut-over approver | `FOUNDER` (prices), `FINANCE_CONTROLLER` (bank details), `HO_INVENTORY_CONTROLLER` (opening stock), `EXTERNAL_REVIEWER` (tax rules) | Approves the requests the load raised, through `POST /admin/approvals/:id/decision`                 |

- `CUTOVER_LOADER` holds maker permissions only (no `wf.approval.decide`, no `*.approve`, no `*.verify`). Assigning it
  needs Founder approval, because it carries sensitive permissions (bank details, tax configuration).
- The approval steps are the normal policies; nothing is bypassed. The workflow engine refuses a decision by the
  person who raised the request (`WF_MAKER_CHECKER`) and by anyone without the policy's role (`WF_NOT_APPROVER`).
  The CLI also refuses to start when the maker and approver are the same user.
- The approver may be one person holding the four roles for the cut-over window, or the four owners
  (Founder, Finance Controller, HO Inventory Controller, External Reviewer) each with their own credentials, running
  the entity they own (for example `load prices` with the Founder as approver). The role assignments for the window
  are removed after cut-over, and the assignment and removal are both in the audit log.
- Without approver credentials the load still runs: requests wait in the approvers' Back Office inboxes, the
  summary counts them under `pendingApproval`, and a later `--apply` run with the approver completes them.
- In-flight POs skip `PO_APPROVAL` by design (they were approved and placed before ENZI ERP, OD-46). The check is the
  reconciliation of every PO's open quantity and value, signed by the Founder and the Sourcing Manager (§6).
- Every API call is in the audit log under the loader's or the approver's user id, with the run's evidence in
  `load-log.jsonl`.

## 4. Rehearsals (two before G3)

Run on staging restored from a production-like snapshot, with the real extracts.

| Step | What                                                                                                                          | Who                                |
| ---- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| R1   | Prerequisites set up in the Back Office (§2); loader and approver accounts created                                            | IT                                 |
| R2   | Extract source data into the templates; record extract time and row counts                                                    | Data owners                        |
| R3   | `load all --dir … ` (dry run). Fix every row in the `*.errors.csv` files at source; repeat until clean                        | IT + data owners                   |
| R4   | `load all --dir … --apply`; record duration per entity from `summary.json` / `load-log.jsonl`                                 | IT, approver                       |
| R5   | `reconcile --dir …`; investigate every MISMATCH                                                                               | IT + Finance                       |
| R6   | Re-run `load all --apply` and confirm every entity shows `toLoad = 0` (idempotency)                                           | IT                                 |
| R7   | Spot checks in the Back Office: 10 random styles (SKUs, barcodes, prices), 5 POs against supplier copies, stock at each store | Merchandising, Sourcing, Inventory |
| R8   | Write up timings, defects and fixes; agree the production schedule                                                            | IT                                 |

Rehearsal 1 proves the files and the process; rehearsal 2 is a timed dress rehearsal that must finish clean (no
errors, every reconciliation line MATCH) within the planned window. Keep each rehearsal's `cutover-runs/` folder as
evidence for `GO_LIVE_CHECKLIST.md` B6.

## 5. Production load (M6 day 0) and freeze points

| When   | Freeze / action                                                                                                  |
| ------ | ---------------------------------------------------------------------------------------------------------------- |
| T-7 d  | Masters freeze in the old tools: no new styles, colours, suppliers or HSN codes without the cut-over lead's OK   |
| T-5 d  | Load and reconcile masters (files 1–6) in production; approve prices (file 7) for the launch date                |
| T-48 h | Purchasing freeze: no new POs or PO changes outside ENZI. Final in-flight PO extract; load and reconcile file 8  |
| T-24 h | Stock freeze: no stock movements in the old tools. Physical count or final stock extract per location and bin    |
| T-12 h | Load and reconcile file 9 (opening stock); Finance checks stock value per location against the closing valuation |
| T-0    | Sign-off (§7), then go-live steps D3–D6 in `GO_LIVE_CHECKLIST.md`                                                |

After a freeze, a change goes into ENZI ERP directly through the Back Office, not into the extract. If a reconciliation
line does not match: correct the source row and re-run the entity (the loader adds what is missing), or correct the
record in the Back Office. Never edit the database directly.

The opening stock posts stock movements and valuation only. The general-ledger opening balances (including the
inventory account) are Finance's opening journal under `MANUAL_JOURNAL`; Finance agrees it to the reconciled stock
value per entity before the first period opens (go-live step D3).

## 6. Reconciliation report

`reconcile` prints and writes `reconciliation.csv` (`entity, scope, measure, source, system, status`):

| Entity        | Checks                                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| hsn           | HSN codes; approved rate rules with the file's `effective_from`                                                      |
| suppliers     | suppliers; approved suppliers; active (verified) bank accounts ending in the file's last four digits                 |
| size-scales   | scales; sizes                                                                                                        |
| colours       | colours                                                                                                              |
| styles        | styles; style colours; SKUs = colours × sizes; SKUs with a primary barcode                                           |
| barcodes      | barcodes on the right SKU                                                                                            |
| prices        | per price list: prices in force or scheduled at the file's price                                                     |
| in-flight-pos | per PO: `legacy_capture` flag, lines, open quantity, open value (quantity × unit price, PO currency); totals         |
| opening-stock | per location: quantity and value posted by `OPENING_STOCK` adjustments (from the stock ledger); quantity on hand now |

"Quantity on hand now" must match at cut-over; once trading starts it moves, and only the posted lines matter.

## 7. Sign-off

| Check                                                               | Signed by                        | Date | Evidence (run folder) |
| ------------------------------------------------------------------- | -------------------------------- | ---- | --------------------- |
| Rehearsal 1 complete; defects closed                                | IT                               |      |                       |
| Rehearsal 2 clean and within the window                             | IT, Finance                      |      |                       |
| Production masters reconciled (files 1–7)                           | Merchandising, Finance           |      |                       |
| Production in-flight POs reconciled (file 8)                        | Founder, Sourcing Manager        |      |                       |
| Production opening stock reconciled by location, quantity and value | HO Inventory Controller, Finance |      |                       |
| Cut-over role assignments removed                                   | IT                               |      |                       |
