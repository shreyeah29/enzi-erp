# ADR 0001: Thin SQL helper instead of an ORM; in-process outbox dispatcher instead of pg-boss

- Status: accepted (2026-12-04)
- Context: spec §7.2 lists Drizzle ORM and pg-boss as the default choices.

## Decision

1. **Data access** uses `pg` with a thin helper (`apps/api/src/platform/db/db.ts`, `sql.ts`), not Drizzle.
   - Migrations are hand-written SQL, so the schema already lives in SQL. Keeping a second model in TypeScript would duplicate it.
   - Exclusion constraints, ltree, partial unique indexes, `FOR UPDATE` row locks and advisory locks are used everywhere.
     They read more clearly in SQL than in an ORM's query builder.
   - `Db.tx` binds a transaction to the async call chain (AsyncLocalStorage). Services compose without passing a
     transaction handle, and nested calls reuse the outer transaction.
2. **Background work** runs on an in-process scheduler plus a transactional outbox (`platform/outbox`, `platform/jobs`),
   not pg-boss.
   - Events are written in the same transaction as the business change. A dispatcher then delivers them to the
     subscribers registered on the `EventBus`, at least once, with idempotency per subscriber and a dead state after 10 attempts.
   - Jobs take a Postgres advisory lock, so several workers can run safely. `PROCESS_ROLE` decides whether a process
     runs jobs.

## Consequences

- No generated types: services declare small row interfaces next to their queries. `toApi` maps snake_case rows to the camelCase API shape.
- The outbox can move to pg-boss or a broker later without changing publishers, because `OutboxService.publish` is the only entry point.
