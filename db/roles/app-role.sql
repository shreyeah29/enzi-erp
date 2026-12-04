-- Database roles for a deployed ENZI ERP database (SECURITY_REVIEW M3, spec §13.7).
--
--   enzi_owner  owns every schema, table, sequence and function. tools/migrate.mjs connects as this role
--               (DATABASE_URL). Never used by the running API.
--   enzi_app    the runtime role of the API and worker (APP_DATABASE_URL). DML only: it does not own any table, so
--               it cannot ALTER TABLE ... DISABLE TRIGGER, DROP, or TRUNCATE. On the append-only tables (audit log,
--               ledgers) it has SELECT and INSERT only. The immutability triggers stay as defence in depth.
--
-- This is NOT a migration: roles are cluster-wide and need a role with CREATEROLE (the RDS master user, or a
-- superuser). Run it once per database, and again after any migration that adds a schema or an append-only table
-- (it is idempotent):
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
--        -v owner_password="$ENZI_OWNER_PASSWORD" -v app_password="$ENZI_APP_PASSWORD" \
--        -v current_owner=enzi -f db/roles/app-role.sql
--
--   current_owner: the role that ran the migrations until now (its objects are handed to enzi_owner).
--
-- Then set DATABASE_URL=postgres://enzi_owner:...@host/db and APP_DATABASE_URL=postgres://enzi_app:...@host/db.
-- Local development keeps the single role from .env.example and does not need this script.

\set ON_ERROR_STOP on

-- ---------- roles ----------
SELECT format('CREATE ROLE enzi_owner LOGIN PASSWORD %L', :'owner_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'enzi_owner') \gexec
SELECT format('CREATE ROLE enzi_app LOGIN PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'enzi_app') \gexec
ALTER ROLE enzi_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
ALTER ROLE enzi_owner NOSUPERUSER NOCREATEROLE NOBYPASSRLS;

SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO enzi_app', current_database()) \gexec
SELECT format('GRANT CONNECT, CREATE ON DATABASE %I TO enzi_owner', current_database()) \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- ---------- ownership: everything the old owner holds moves to enzi_owner ----------
SELECT format('REASSIGN OWNED BY %I TO enzi_owner', :'current_owner')
WHERE :'current_owner' <> 'enzi_owner' \gexec

-- ---------- runtime grants ----------
-- Application schemas: every non-system schema except public (public holds schema_migrations and helper functions).
CREATE TEMP TABLE _enzi_schemas AS
SELECT nspname AS s FROM pg_namespace
WHERE nspname NOT IN ('public','information_schema') AND nspname NOT LIKE 'pg\_%';

SELECT format('GRANT USAGE ON SCHEMA %I TO enzi_app', s) FROM _enzi_schemas \gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO enzi_app', s) FROM _enzi_schemas \gexec
SELECT format('GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %I TO enzi_app', s) FROM _enzi_schemas \gexec
SELECT format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO enzi_app', s) FROM _enzi_schemas \gexec
GRANT USAGE ON SCHEMA public TO enzi_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO enzi_app;
GRANT SELECT ON public.schema_migrations TO enzi_app;  -- health check reads the applied version

-- Tables created later by enzi_owner (new migrations) get the same DML grants automatically.
ALTER DEFAULT PRIVILEGES FOR ROLE enzi_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO enzi_app;
ALTER DEFAULT PRIVILEGES FOR ROLE enzi_owner GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO enzi_app;
ALTER DEFAULT PRIVILEGES FOR ROLE enzi_owner GRANT EXECUTE ON FUNCTIONS TO enzi_app;

-- Never: TRUNCATE, REFERENCES or TRIGGER on anything.
SELECT format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA %I FROM enzi_app', s) FROM _enzi_schemas \gexec

-- ---------- append-only tables: SELECT and INSERT only ----------
-- Audit log (§13.7, AC-06) and the ledgers (§5.22): GL lines, stock movements, tax document lines, plus the
-- insert-only records guarded by triggers in 0021 and 0028.
SELECT format('REVOKE UPDATE, DELETE ON %s FROM enzi_app', t)
FROM unnest(ARRAY[
  'audit.audit_log',
  'fin.journal_line',
  'inv.stock_movement',
  'tax.tax_document_line',
  'cs.case_note',
  'fin.supplier_payment',
  'hr.payroll_result'
]) AS t
WHERE to_regclass(t) IS NOT NULL \gexec

DROP TABLE _enzi_schemas;

-- ---------- check ----------
SELECT c.oid::regclass AS table, has_table_privilege('enzi_app', c.oid, 'UPDATE') AS app_can_update,
       has_table_privilege('enzi_app', c.oid, 'TRUNCATE') AS app_can_truncate,
       pg_get_userbyid(c.relowner) AS owner
FROM pg_class c WHERE c.oid IN ('audit.audit_log'::regclass, 'fin.journal_line'::regclass);
