# Coding standards

These rules implement the specification (`docs/ENZI_ERP_MASTER_BUILD_SPECIFICATION.md`, §5.1, §7, §8, §16). CI enforces
the ones marked **(CI)**.

## Language and formatting

- TypeScript strict mode, `noUncheckedIndexedAccess`, ES modules everywhere (relative imports end in `.js`). **(CI)**
- Prettier formats code: single quotes, trailing commas, width 110. **(CI)**
- ESLint: no `console.log` outside entry points and tools, `===` only, type-only imports marked `type`. **(CI)**
  NestJS code under `apps/api/src` keeps value imports for injected classes, because DI needs the emitted metadata.

## Module boundaries (spec §7.1, §7.3)

- Each business module lives in `apps/api/src/modules/<module>/` and owns its Postgres schema (`pim`, `src`, `inv`, …).
- Other modules use it only through its `index.ts`, or through its domain events. **(CI: dependency-cruiser)**
- `platform/` never imports business modules. Packages never import apps. Front ends never import API code. **(CI)**
- A module never reads or writes another module's tables. Cross-module reads go through the owning module's API or
  `rpt` views.

## Database (spec §5.1, §7.4)

- Every change is a new forward-only file `db/migrations/NNNN_snake_case.sql`. An applied file is never edited:
  the runner checks SHA-256 checksums and fails on any change. **(CI)**
- Migrations are idempotent where possible (`IF NOT EXISTS`) and run in a transaction.
- Primary keys are UUIDv7 (`@enzi/domain-kernel` `uuidv7()`). Standard columns: `id, created_at, created_by,
updated_at, updated_by, row_version`.
- Money is `numeric(18,4)` with a currency code; FX rates are `numeric(18,8)`; never floating point.
- Enumerations are `text` with a `CHECK` constraint.
- The stock ledger and audit trail are append-only. Corrections are new reversing rows.
- Document statuses change only through the module's `StateMachine`, never by writing `status` directly.

## API (spec §8)

- Routes: `/api/v1/{admin,store,field,commerce,webhooks,integration}/…`; health at `/api/v1/health`.
- Request and response shapes are Zod schemas in `@enzi/contracts`; the front end parses responses with the same
  schemas.
- Errors are RFC 7807 `application/problem+json` with a stable `code`.
- Write endpoints that can be retried accept an `Idempotency-Key` header.

## Testing (spec §16)

- Unit tests sit next to the code (`*.test.ts`); API end-to-end tests sit in `apps/api/test/`.
- Every state machine, tax calculation and stock posting gets unit tests for both allowed and forbidden paths.
- Tests that need Postgres use `TEST_DATABASE_URL` and a migrated database.

## Security

- Never commit secrets. `.env` is git-ignored; `.env.example` holds local-only placeholders.
- Configuration is validated at start-up (`apps/api/src/platform/config/env.ts`), and the process exits if it is invalid.

## Git

- Branch names: `claude/<short-description>-<session-id>` for agent work, or `<type>/<short-description>`.
- Every PR must pass `ci`. `main` deploys to staging once the cloud set-up exists.
