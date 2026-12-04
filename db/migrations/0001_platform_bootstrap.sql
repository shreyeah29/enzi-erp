-- 0001 Platform bootstrap (spec §5.1, §7.4).
-- Extensions and one schema per module. Tables arrive in later migrations, module by module.
CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- digests, gen_random_bytes
CREATE EXTENSION IF NOT EXISTS citext;     -- case-insensitive codes and e-mail addresses
CREATE EXTENSION IF NOT EXISTS ltree;      -- hierarchies (org units, product categories)
CREATE EXTENSION IF NOT EXISTS pg_trgm;    -- fuzzy search (spec §7.1)
CREATE EXTENSION IF NOT EXISTS btree_gist; -- exclusion constraints on validity ranges (prices, tax rates)

-- Platform
CREATE SCHEMA IF NOT EXISTS org;    -- legal entities, locations, org structure
CREATE SCHEMA IF NOT EXISTS iam;    -- users, roles, permissions, sessions
CREATE SCHEMA IF NOT EXISTS wf;     -- approvals and workflow
CREATE SCHEMA IF NOT EXISTS doc;    -- documents, attachments, numbering
CREATE SCHEMA IF NOT EXISTS msg;    -- messaging templates and outbox
CREATE SCHEMA IF NOT EXISTS intg;   -- integration endpoints, logs, outbox/inbox
CREATE SCHEMA IF NOT EXISTS audit;  -- append-only audit trail
-- Business modules
CREATE SCHEMA IF NOT EXISTS pim;    -- product information
CREATE SCHEMA IF NOT EXISTS dev;    -- product development, samples, tech packs
CREATE SCHEMA IF NOT EXISTS src;    -- sourcing and purchasing
CREATE SCHEMA IF NOT EXISTS qa;     -- quality
CREATE SCHEMA IF NOT EXISTS prd;    -- production and job work
CREATE SCHEMA IF NOT EXISTS lgx;    -- logistics, shipments, landed cost
CREATE SCHEMA IF NOT EXISTS inv;    -- stock ledger
CREATE SCHEMA IF NOT EXISTS wms;    -- warehouse operations
CREATE SCHEMA IF NOT EXISTS rpl;    -- replenishment and allocation
CREATE SCHEMA IF NOT EXISTS pos;    -- store POS
CREATE SCHEMA IF NOT EXISTS om;     -- online order management
CREATE SCHEMA IF NOT EXISTS rtn;    -- returns
CREATE SCHEMA IF NOT EXISTS crm;    -- customers and loyalty
CREATE SCHEMA IF NOT EXISTS cs;     -- customer service
CREATE SCHEMA IF NOT EXISTS fin;    -- finance
CREATE SCHEMA IF NOT EXISTS tax;    -- GST, e-invoice, e-way bill
CREATE SCHEMA IF NOT EXISTS hr;     -- people, attendance, claims
CREATE SCHEMA IF NOT EXISTS ctl;    -- control tower
CREATE SCHEMA IF NOT EXISTS rpt;    -- reporting views (read-only)
