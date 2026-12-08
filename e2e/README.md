# ENZI end-to-end tests

Browser tests of the golden workflows (spec §6, §15 "End-to-end") and accessibility checks
(§15 "Accessibility") across the four apps, with [Playwright](https://playwright.dev) on Chromium.

## Running

```sh
pnpm install
pnpm e2e:install                      # Chromium only (CI adds --with-deps)
createdb -h localhost -U enzi enzi_e2e # once; the suite migrates it
E2E_DATABASE_URL=postgres://enzi:enzi_dev_pw@localhost:5432/enzi_e2e pnpm e2e
```

`pnpm e2e` builds the shared packages, then Playwright:

1. starts the **API** on port 3200 against the e2e database: it migrates the database (idempotent),
   builds `@enzi/api` and runs `apps/api/dist/main.js` with `PROCESS_ROLE=all`, so the job scheduler and the
   outbox run in the same process;
2. builds and serves each app with `vite preview`, which proxies `/api` to the API:

   | App         | Port |
   | ----------- | ---- |
   | Back Office | 4273 |
   | Field       | 4274 |
   | Store       | 4275 |
   | Storefront  | 4276 |

3. seeds a fresh dataset (`global-setup.ts` → `seed/seed.ts`), then runs the specs one at a time.

Useful options:

| Variable / flag                                               | Effect                                                                                                                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `E2E_DATABASE_URL`                                            | Database to use. Default `postgres://enzi:enzi_dev_pw@localhost:5432/enzi_e2e`. Use a database of its own: the suite adds data on every run. |
| `E2E_SKIP_BUILD=1`                                            | Serve the apps' existing `dist/` builds instead of rebuilding them.                                                                          |
| `E2E_AXE_LOG=1`                                               | Print the moderate and minor axe findings (they are always attached to the HTML report).                                                     |
| `pnpm --filter @enzi/e2e e2e specs/6.08-online-order.spec.ts` | Run one spec.                                                                                                                                |
| `--headed`, `--ui`, `--debug`                                 | Usual Playwright flags.                                                                                                                      |

Outside CI, servers already listening on these ports are reused, which is handy when iterating; stop them to
test a fresh build. Reports, traces and screenshots of failures land in `e2e/.data/` (git-ignored):
`npx playwright show-report e2e/.data/report`.

CI runs the suite nightly and on demand (`.github/workflows/e2e.yml`), with a Postgres service, and uploads
the report.

## The seed

The seed works through the real API wherever the API offers the action. Each run creates its own dataset
under a fresh six-character tag, so runs never collide and the database never needs resetting:

- an Indian legal entity with GSTIN, a warehouse and a store, fiscal years and invoice series;
- users for each role a spec needs (password in the fixture);
- PIM: a season, a category, a size scale, an active legging style with prices and stock;
- two tills (one for the golden flow, one for the accessibility pass);
- sourcing: a supplier, a style for the PO spec, and an issued PO with a planned final inspection.

A few steps call services in-process (the API's own `dist` code, no listener): bootstrap rows the API has no
endpoint for (first users and organisation rows), password hashing, opening stock and bulk approval. The
fixture is written to `e2e/.data/fixture.json` and read by the specs via `support/fixture.ts`.

Style codes start with a key that sorts the newest run first, so capped pickers and listings (the Back Office
style picker reads 200 styles, the storefront catalogue 100) always contain the run's styles.

`[ASM]` The seed creates the `ENZ-SG` sourcing entity if the database lacks it, because the PO flow buys
through it.

## Specs

| Spec                                     | §6 flow                                          | What it proves                                                                                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `6.07-6.10-6.13-store-sale-return-close` | 6.07 store sale, 6.10 return, 6.13 session close | Store: device set-up, open a session, cash sale with change, card sale on the terminal, return to store credit, blind close with a cash difference and reason.                                       |
| `6.08-online-order`                      | 6.08 online order                                | Storefront browse, bag, guest checkout with OTP, UPI through the sandbox gateway (signed webhook), warehouse pick/pack/book, Back Office dispatch, courier delivery, order status on the storefront. |
| `6.03-po-approval`                       | 6.03 purchase order                              | Back Office: sourcing manager builds a PO with a size matrix, submits; founder approves; issue to the supplier.                                                                                      |
| `6.03-qa-inspection-release`             | 6.03 QA before shipment                          | Field (phone viewport): inspector records a final inspection with a photo; Back Office QC manager releases the lot.                                                                                  |
| `6.06-transfer-store-receipt`            | 6.06 stock transfer                              | Back Office creates, approves, picks and dispatches a transfer by barcode scan; Store handheld receives it short; the variance and its exception appear.                                             |
| `a11y-store`                             | §15 accessibility                                | Store: sign-in, device set-up, sell (empty, cart, cash and card tenders), group stock, returns, session open and close.                                                                              |
| `a11y-storefront`                        | §15 accessibility                                | Storefront: home, listing, product, bag, checkout (with the OTP step), account.                                                                                                                      |

## Accessibility policy

`expectAccessible()` (in `support/ui.ts`) runs axe with the WCAG 2.0/2.1 A and AA rules on the screen as it
settles (no loading placeholders, no running transitions). **Serious and critical violations fail the
test**; moderate and minor ones are attached to the report. Add a check to any new main screen.

## Writing specs

- Find elements by role and accessible name (`getByRole`, `getByLabel`); `field()` matches Mantine labels
  with or without the required-field asterisk, and `choose()` picks from a Mantine select.
- Do side work (webhooks, warehouse tasks, OTP codes) through `support/api.ts` instead of the UI of another app.
- Wait on state with `expect(...)` or `expect.poll(...)`, never on fixed sleeps. Specs run with no retries: a
  spec that needs one is broken.
