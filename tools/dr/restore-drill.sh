#!/usr/bin/env bash
# ENZI ERP restore drill (spec §15 "DR", AC-48, OD-29: RPO <= 5 min, RTO <= 2 h).
#
# Restores a backup of SOURCE_URL into a fresh, isolated database, checks it, and measures RPO and RTO.
#   - Default mode takes a logical backup (pg_dump -Fc) first, so the drill can run anywhere, including locally.
#   - BACKUP_FILE=<path> restores an existing dump instead (for example one exported from the managed
#     database's PITR snapshot), which is what the production drill uses.
#
# RPO is measured as the window of committed writes lost: (newest audit row in the source at incident time) -
# (newest audit row in the restored copy). On a quiet database the RPO is therefore 0.
# RTO is measured from the start of the restore to the end of the checks.
#
# Usage:
#   SOURCE_URL=postgres://... ADMIN_URL=postgres://.../postgres tools/dr/restore-drill.sh
# Optional: BACKUP_FILE, TARGET_DB (default enzi_dr_<timestamp>), KEEP_TARGET=1, RPO_SECONDS=300, RTO_SECONDS=7200,
#           REPORT=<path> (default ./dr-drill-<timestamp>.json)
set -euo pipefail

: "${SOURCE_URL:?set SOURCE_URL to the database being protected}"
: "${ADMIN_URL:?set ADMIN_URL to a maintenance database URL with CREATEDB (e.g. .../postgres)}"
RPO_SECONDS="${RPO_SECONDS:-300}"
RTO_SECONDS="${RTO_SECONDS:-7200}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET_DB="${TARGET_DB:-enzi_dr_$(echo "$STAMP" | tr "[:upper:]" "[:lower:]")}"
REPORT="${REPORT:-./dr-drill-${STAMP}.json}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

target_url() { # replace the database name in ADMIN_URL
  local base="${ADMIN_URL%/*}"
  local q=""
  [[ "$ADMIN_URL" == *\?* ]] && q="?${ADMIN_URL#*\?}"
  echo "${base}/${TARGET_DB}${q}"
}
now() { date -u +%s; }

incident_at="$(now)"
echo "[drill] incident declared at $(date -u -r "$incident_at" +%FT%TZ 2>/dev/null || date -u -d "@$incident_at" +%FT%TZ)"

if [[ -z "${BACKUP_FILE:-}" ]]; then
  BACKUP_FILE="$WORK/source.dump"
  echo "[drill] taking logical backup of the source"
  pg_dump --format=custom --no-owner --no-privileges --file "$BACKUP_FILE" "$SOURCE_URL"
fi

restore_start="$(now)"
echo "[drill] creating isolated database $TARGET_DB"
psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -qc "CREATE DATABASE \"$TARGET_DB\""
TURL="$(target_url)"
echo "[drill] restoring"
pg_restore --no-owner --no-privileges --exit-on-error --jobs 4 --dbname "$TURL" "$BACKUP_FILE"

echo "[drill] verifying"
q() { psql "$TURL" -v ON_ERROR_STOP=1 -Atqc "$1"; }
src_q() { psql "$SOURCE_URL" -v ON_ERROR_STOP=1 -Atqc "$1"; }
migrations_src="$(src_q "SELECT count(*) FROM public.schema_migrations" 2>/dev/null || echo n/a)"
migrations_dst="$(q "SELECT count(*) FROM public.schema_migrations" 2>/dev/null || echo n/a)"
unbalanced="$(q "SELECT count(*) FROM (SELECT j.id FROM fin.journal_entry j JOIN fin.journal_line l ON l.journal_id=j.id WHERE j.status IN ('posted','reversed') GROUP BY j.id HAVING sum(l.debit)<>sum(l.credit)) x")"
ledger_mismatch="$(q "WITH l AS (SELECT item_type, coalesce(sku_id,material_id) i, location_id, bin_id, stock_status, owner_legal_entity_id, sum(qty) q FROM inv.stock_movement GROUP BY 1,2,3,4,5,6), b AS (SELECT item_type, coalesce(sku_id,material_id) i, location_id, bin_id, stock_status, owner_legal_entity_id, qty_on_hand q FROM inv.stock_balance) SELECT count(*) FROM l FULL JOIN b USING (item_type,i,location_id,bin_id,stock_status,owner_legal_entity_id) WHERE coalesce(l.q,0)<>coalesce(b.q,0)")"
audit_src="$(src_q "SELECT count(*) FROM audit.audit_log")"
audit_dst="$(q "SELECT count(*) FROM audit.audit_log")"
last_write="$(q "SELECT coalesce(extract(epoch FROM max(occurred_at))::bigint, 0) FROM audit.audit_log")"
restore_end="$(now)"

src_last_write="$(src_q "SELECT coalesce(extract(epoch FROM max(occurred_at))::bigint, 0) FROM audit.audit_log")"
rpo=$(( src_last_write - last_write ))
(( rpo < 0 )) && rpo=0
rto=$(( restore_end - restore_start ))
ok=true
[[ "$unbalanced" == 0 && "$ledger_mismatch" == 0 && "$migrations_src" == "$migrations_dst" ]] || ok=false
(( rpo <= RPO_SECONDS && rto <= RTO_SECONDS )) || ok=false

cat > "$REPORT" <<JSON
{
  "drill_at": "$STAMP",
  "target_db": "$TARGET_DB",
  "rpo_seconds": $rpo,
  "rpo_target_seconds": $RPO_SECONDS,
  "rto_seconds": $rto,
  "rto_target_seconds": $RTO_SECONDS,
  "migrations_source": "$migrations_src",
  "migrations_restored": "$migrations_dst",
  "audit_rows_source": $audit_src,
  "audit_rows_restored": $audit_dst,
  "unbalanced_journals": $unbalanced,
  "stock_ledger_mismatches": $ledger_mismatch,
  "passed": $ok
}
JSON
cat "$REPORT"

if [[ -z "${KEEP_TARGET:-}" ]]; then
  psql "$ADMIN_URL" -qc "DROP DATABASE \"$TARGET_DB\"" >/dev/null
fi
$ok || { echo "[drill] FAILED (see $REPORT)"; exit 1; }
echo "[drill] PASSED: RPO ${rpo}s <= ${RPO_SECONDS}s, RTO ${rto}s <= ${RTO_SECONDS}s"
