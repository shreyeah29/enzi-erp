# Disaster recovery runbook

Milestone M5. Spec §7.4 (recovery and backups), §13.3 (encrypted backups), §15 (DR drill), AC-48.

## Targets

| Item              | Target                                                         | Source                                                                      |
| ----------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| RPO               | ≤ 5 minutes (point-in-time recovery)                           | §7.4; OD-29 default, pending the Founder/IT decision ("stricter than that") |
| RTO               | ≤ 2 hours                                                      | §7.4; OD-29 default                                                         |
| Daily snapshot    | kept 35 days                                                   | §7.4                                                                        |
| Monthly snapshot  | kept 8 years for the financial schemas (`fin`, `tax`, `audit`) | §7.4, DQ 11.7                                                               |
| Backup encryption | KMS at rest                                                    | §13.3                                                                       |

If OD-29 is decided with stricter numbers, change `RPO_SECONDS` / `RTO_SECONDS` in the drill and this table.

## What must be in place before go-live (infrastructure)

1. **Managed PostgreSQL 16:**
   - Multi-AZ, with PITR enabled (WAL archiving every ≤ 5 min).
   - Automated daily snapshots retained 35 days.
   - A monthly snapshot copied to the archive vault with an 8-year lock.
2. **Object storage:**
   - Versioning on, with cross-region replication for the documents bucket. Invoices and tax documents (`invoice_8y`) must survive a region loss.
   - The lifecycle policy must not delete `invoice_8y` objects. The app's purge job only deletes objects whose `delete_after` has passed and that are not on legal hold.
3. **Encryption:** all snapshots and the archive vault are encrypted with a KMS key. The key policy lets the DR role restore.
4. **Infrastructure as code:** the API, worker and storefront task definitions can be redeployed into the recovery environment in under 30 minutes.
5. **Secrets:** application secrets (DB URL, JWT keys, provider keys, `MSG_WEBHOOK_SECRET`) are in the cloud secret store and replicated to the recovery region.

## Restore procedure (production incident)

| Step | Owner    | Action                                                                                                                                                                                                               | Time budget |
| ---- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| 1    | On-call  | Declare the incident and note the time (T0). Freeze deployments. Put stores on the "waiting for connection" state: the POS does not sell offline (DQ 8.4), so no data is created at the edge.                        | 5 min       |
| 2    | On-call  | Choose the recovery point: the latest PITR time before the fault, or the last good snapshot if the fault is logical corruption.                                                                                      | 10 min      |
| 3    | DBA      | Restore the managed database to a **new** instance at that point. Never restore over the damaged instance; keep it for forensics.                                                                                    | 30–60 min   |
| 4    | DBA      | Run the verification checks below against the new instance (`tools/dr/restore-drill.sh` in `BACKUP_FILE` mode, or the SQL in it).                                                                                    | 10 min      |
| 5    | Platform | Point the API and worker secrets at the new instance and redeploy. The worker resumes outbox delivery; consumers are idempotent, so redelivery is safe.                                                              | 15 min      |
| 6    | Platform | Smoke test: `GET /api/v1/health`; Back Office sign-in; a POS sale on the pilot till; a storefront catalogue read.                                                                                                    | 10 min      |
| 7    | Finance  | Compare the restored GST series with the e-invoice / IRN provider log. Any IRN issued after the recovery point is re-registered from the provider record before new invoices are raised (gap-free numbering, §13.7). | 15 min      |
| 8    | On-call  | Reopen stores. Record the actual RPO (data lost) and RTO (T0 → step 8) in the incident log.                                                                                                                          | —           |

Data lost after the recovery point is re-entered from the source documents: card-terminal batch reports, courier manifests and payment-gateway settlement files (the FIN settlement import detects duplicates).

## Verification checks (run on every restore and every drill)

These are automated in `tools/dr/restore-drill.sh` and mirror the release data-integrity suite (`apps/api/test/data-integrity.e2e.test.ts`):

- **Migrations:** the restored `schema_migrations` count equals the source.
- **Journals:** every posted or reversed journal balances (debits = credits).
- **Stock ledger:** the ledger rebuild (sum of `inv.stock_movement`) equals `inv.stock_balance` for every key.
- **Audit:** the restored audit row count is consistent with the source, and the newest audit timestamp is used to measure the RPO.

## Drill (AC-48), quarterly and before G3

```bash
# Local or staging: logical backup + restore into an isolated database
SOURCE_URL=postgres://enzi:...@host:5432/enzi \
ADMIN_URL=postgres://admin:...@host:5432/postgres \
tools/dr/restore-drill.sh

# Production-like: restore an export of the PITR snapshot
BACKUP_FILE=/secure/drill/enzi-pitr.dump SOURCE_URL=... ADMIN_URL=... tools/dr/restore-drill.sh
```

The script writes a JSON report and exits non-zero if any check fails or the RPO/RTO targets are missed. Attach
the report to the G3 sign-off pack.

### Drill log

| Date       | Environment                               | Source size  | RPO | RTO | Result | Notes                                                                                                      |
| ---------- | ----------------------------------------- | ------------ | --- | --- | ------ | ---------------------------------------------------------------------------------------------------------- |
| 2026-12-04 | Local (PG 16, logical dump of `enzi_dev`) | small dev DB | 0 s | 1 s | Passed | Script validation only. The staging drill with production-sized data and PITR is still required for AC-48. |
