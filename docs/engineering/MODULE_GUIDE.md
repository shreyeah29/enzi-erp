# Module guide: how to build a business module

Read this with `CODING_STANDARDS.md` and the module's sections of the specification:
§4.x for behaviour, §5.x for the data model, §6 for workflows, §8 for API and events, §11 for permissions and §16 for acceptance criteria.
Use the `ctl` and `pim` modules as worked examples.

## Layout

```
apps/api/src/modules/<mod>/
  <mod>.module.ts       Nest module; registers jobs, event subscribers and approval handlers in onModuleInit
  <mod>.schemas.ts      zod input schemas (parse with platform/http/validation.ts `parse`)
  <thing>.service.ts    business logic; every write runs in this.db.tx(...)
  <mod>.controller.ts   thin HTTP layer under /admin/<mod> (Back Office), /field/... or /store/...
  index.ts              the ONLY file other modules may import: exports the module and public services
db/migrations/NNNN_<mod>_<topic>.sql   tables, seed data, permissions and grants
apps/api/test/<mod>.e2e.test.ts        acceptance-criteria tests against a real Postgres
```

Register the module with one line in `apps/api/src/modules/index.ts` (keep the list alphabetical).

## Platform services (inject with `@Inject(Class)`)

| Need             | Use                                                                                                                                                                                                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQL              | `Db`: `query<T>`, `one<T>`, `tx(fn)` (nested calls reuse the transaction), `detached(fn)`                                                                                                                                                                                         |
| Row helpers      | `insertRow(db, 'schema.table', camelValues)` fills id and standard columns; `updateRow(db, table, id, patch, expectedVersion?)`; `getRow`, `lockRow`; `toApi` / `toApiAll`                                                                                                        |
| Errors           | `AppError.badRequest / notFound / conflict / forbidden / rule(code, message)` (rule = 422 business rule, code `MOD_SOMETHING`)                                                                                                                                                    |
| Who is acting    | `RequestContext.userId()`, `RequestContext.actor()`                                                                                                                                                                                                                               |
| Permissions      | `@RequirePermission('mod.thing.action')` on the route; scoped checks with `AccessService.assert(perm, {legalEntityId, locationId})`; lists with `scopeFilter(perm)` + `scopeSql(...)`                                                                                             |
| Audit            | `AuditService.record({action, subjectType, subjectId, before?, after?})` on every create, update and state change                                                                                                                                                                 |
| Approvals        | `ApprovalService.request({policyCode, subjectType, subjectId, snapshot, legalEntityId?, locationId?})`; `registerHandler(subjectType, {onApproved, onRejected})` in onModuleInit. Add new policies in your migration (`wf.approval_policy` + `wf.approval_policy_step`, see 0003) |
| Events           | `OutboxService.publish(type, aggregateType, aggregateId, payload)` inside the transaction; subscribe with `EventBus.subscribe(type, '<mod>.<handler>', handler)`                                                                                                                  |
| Jobs             | `Scheduler.register({code: '<mod>.<job>', every                                                                                                                                                                                                                                   | dailyAt | weeklyAt, run})` |
| Document numbers | `NumberingService.next(docType, {legalEntityId, taxRegistrationId?, locationId?, date})` inside a transaction; `assertOpen` for period checks                                                                                                                                     |
| Org data         | `OrgService.location(id)`, `legalEntity(id)`, `fxRate`, `convertQty`, `assertReason(domain, code, note)`                                                                                                                                                                          |
| Files and photos | `FilesService.createUpload / confirm / attach / attachments`                                                                                                                                                                                                                      |
| Messages         | `MessagingService.send({templateCode, channel, recipient, variables, relatedType, relatedId})`; seed templates in your migration                                                                                                                                                  |
| Exceptions       | `ExceptionService.raise({exceptionType, sourceType, sourceId, title, locationId?, legalEntityId?, data?})` from `modules/ctl` (idempotent per open source); `resolveForSource(...)`                                                                                               |
| Products         | `StyleService`, `MaterialService`, `PriceService`, `SellabilityService` from `modules/pim`                                                                                                                                                                                        |
| Tax              | `TaxConfigService.rateFor(hsnId, taxableUnitValue, date)` from `modules/fin`                                                                                                                                                                                                      |

## Rules

- Never read or write another module's tables in code. Call its exported service, or subscribe to its events.
  (A foreign key to another module's table in SQL is fine.)
- Statuses change through a `StateMachine` from `@enzi/domain-kernel` and are audited.
- Money: `numeric(18,4)` in SQL; in TypeScript use `Decimal` from `@enzi/domain-kernel`, never floats.
- Migrations: next free number only, idempotent (`IF NOT EXISTS`, `ON CONFLICT DO NOTHING`); seed ids use
  `public.enzi_seed_uuid('<kind>:<code>')`; permissions are `INSERT INTO iam.permission` plus `SELECT public.enzi_grant(role, ARRAY[...])`.
  A migration is never edited once it is on the main branch.
- Unknowns: follow the spec's default for the open decision (OD-xx) and note it in a code comment as `[ASM OD-xx]`.

## Tests

- `apps/api/test/support/harness.ts`: `h.start()`, `h.user([{role, scopeType, scopeId}])` returns `{id, email, auth}`,
  `h.org()` builds SG / IN / third entities with a warehouse and Mumbai / Delhi stores, `h.series(docType, le, prefix)`,
  `h.drainEvents()`, `h.runJob(code)`, `h.db`, `h.app.get(Service)`.
- Put module fixtures in `apps/api/test/support/<mod>.ts`. Tests share one database, so make codes unique with `uniq()`.
- Each acceptance criterion the module owns gets at least one test named after it (`AC-07 ...`).
- `pnpm format && pnpm lint && pnpm test` must pass before a commit.
