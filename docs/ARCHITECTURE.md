# ENZI ERP architecture (as built)

This describes the system as implemented in this repository. The design intent is in the master build
specification (§7 system architecture, §8 API, §9 integrations, §10 POS), which is kept outside the repository.

## Shape

```
 Back Office ─┐   Field PWA ─┐   Store PWA ─┐   Storefront ─┐
 (/admin/*)   │   (/field/*) │   (/store/*) │   (/commerce/*)│        Providers (webhooks)
              └──────────────┴──────┬───────┴───────────────┘        /webhooks/{provider}
                                    ▼                                        │
                        apps/api: NestJS modular monolith  ◄─────────────────┘
                 ┌──────────────────────────────────────────────┐
                 │ platform: iam · audit · outbox · wf (approvals)│
                 │ numbering · org · doc (files) · msg · jobs     │
                 │ intg (idempotency, inbound webhooks) · http    │
                 ├──────────────────────────────────────────────┤
                 │ modules: pim dev src prd qa lgx wms inv fin    │
                 │          crm pos oms rtn rpl cs hr ctl         │
                 └──────────────────────────────────────────────┘
                                    ▼
                         PostgreSQL 16 (one schema per module, rpt.* read views)
```

One deployable API process type. Scheduled jobs and outbox delivery run in the same codebase, and can run as a
separate worker process.

## Key mechanisms

| Concern               | Implementation                                                                                                                                                                                                                                                                               |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Data access**       | A thin SQL helper over `pg` with parameterised queries and transactions through AsyncLocalStorage (ADR 0001). No ORM.                                                                                                                                                                        |
| **Module boundaries** | A module imports another only through its `index.ts`. Cross-module reads that would create a cycle go through `rpt.*` SQL views. Enforced by dependency-cruiser.                                                                                                                             |
| **Events**            | Transactional outbox (`intg.outbox_event`) with in-process delivery to idempotent subscribers. FIN posts journals from events, and parks events it cannot post (`fin.unposted_event`).                                                                                                       |
| **Approvals**         | `ApprovalService` with per-policy steps and maker-checker. Handlers register `onApproved` and can register a `snapshotSubject` hash, so a change made after the request cancels it (409).                                                                                                    |
| **Numbering**         | Row-locked gap-free series per legal entity, GSTIN and fiscal year (GST documents).                                                                                                                                                                                                          |
| **Audit**             | Append-only `audit.audit_log`, written for every create, update or state change and for sensitive views.                                                                                                                                                                                     |
| **Immutability**      | DB triggers guard posted journals, tax documents, AP documents, POS sales and payroll results.                                                                                                                                                                                               |
| **Security**          | JWT access plus rotating refresh tokens. MFA for sensitive roles. Lockout after 5 failures. Staff PIN only on registered devices, with device-bound sessions. Rate limits. Security headers. Envelope-encrypted RESTRICTED columns with a keyring. See `docs/operations/SECURITY_REVIEW.md`. |
| **Idempotency**       | An `Idempotency-Key` is required on POS, Field and Commerce commands. The response is stored for 24 h.                                                                                                                                                                                       |
| **Files**             | `FilesService` with signed upload and download URLs, retention classes (`photo_2y`, `invoice_8y`, `hr_record`, …), a purge job with legal hold, MIME and magic-byte checks, and a virus-scan port.                                                                                           |
| **Integrations**      | Ports with local or sandbox adapters: payment gateway, card terminal, courier, WhatsApp, e-mail, SMS, GST e-invoice and e-way bill, bank files, payroll export. Production refuses to start on sandbox adapters unless `ALLOW_SANDBOX_ADAPTERS=true`.                                        |

## Data

- `db/migrations/0001`–`0028`. Each module owns its schema: `pim`, `dev`, `src`, `prd`, `qa`, `lgx`, `wms`, `inv`, `fin`, `tax`, `crm`, `pos`, `om`, `rtn`, `rpl`, `cs`, `hr`, `ctl`. The platform owns `iam`, `org`, `wf`, `audit`, `doc`, `msg`, `intg`; `rpt` holds read-only views.
- The stock ledger (`inv.stock_movement`) is partitioned by business date. Balances are maintained alongside it and checked by the data-integrity suite.
- Business dates are IST.

## Testing

- The API has end-to-end tests against a real PostgreSQL: one file per module, plus the data-integrity and security suites. They run as two Vitest projects: parallel, then serial.
- Front ends: Vitest with Testing Library and jsdom.
- Performance: k6 scripts in `perf/`. Results are in `docs/operations/PERFORMANCE_TEST_PLAN.md`.
