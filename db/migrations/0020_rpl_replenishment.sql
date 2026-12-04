-- 0020 RPL: Replenishment & Allocation (spec §4.10, §5.13, §6.6 W6, §7.9, §8.2, §11.3 row "Replenishment / allocation").
-- RPL plans what stock goes to which store. It owns stock norms (min/max), opening allocation plans, replenishment
-- runs with their proposals, and a sales history used for best-seller ranking. Every stock quantity stays in INV:
-- balances are read through StockService and approved plans / runs become INV transfer orders (§4.10 (d)).

CREATE SCHEMA IF NOT EXISTS rpl;

CREATE SEQUENCE IF NOT EXISTS rpl.run_seq START 1;
CREATE SEQUENCE IF NOT EXISTS rpl.plan_seq START 1;

-- ---------- settings ----------
CREATE TABLE IF NOT EXISTS rpl.setting (
  key varchar(60) PRIMARY KEY,
  value jsonb NOT NULL,
  description varchar(200),
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid
);
INSERT INTO rpl.setting (key, value, description) VALUES
  ('run_days', '["Mon","Thu"]', 'Days (IST) on which the 06:00 replenishment run happens (DQ 9.3, OD-37 family)'),
  ('ranking_window_days', '28', 'Best-seller ranking window in days (DQ 9.2, OD-39)')
ON CONFLICT (key) DO NOTHING;

-- ---------- supply source per store ----------
-- Which warehouse replenishes a store. Without a row, the only active warehouse of the store's entity is used.
CREATE TABLE IF NOT EXISTS rpl.store_source (
  id uuid PRIMARY KEY,
  store_location_id uuid NOT NULL UNIQUE REFERENCES org.location(id),
  source_location_id uuid NOT NULL REFERENCES org.location(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (store_location_id <> source_location_id)
);

-- ---------- stock norms (§5.13) ----------
CREATE TABLE IF NOT EXISTS rpl.stock_norm (
  id uuid PRIMARY KEY,
  location_id uuid NOT NULL REFERENCES org.location(id),
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  min_qty integer NOT NULL,
  max_qty integer NOT NULL,
  valid_from date NOT NULL DEFAULT current_date,
  set_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (location_id, sku_id),
  CHECK (min_qty >= 0 AND min_qty <= max_qty)
);
CREATE INDEX IF NOT EXISTS stock_norm_sku_idx ON rpl.stock_norm (sku_id);

-- ---------- opening allocation plans (§5.13, DQ 6.5) ----------
CREATE TABLE IF NOT EXISTS rpl.allocation_plan (
  id uuid PRIMARY KEY,
  plan_no varchar(30) NOT NULL UNIQUE,
  plan_type text NOT NULL DEFAULT 'new_store' CHECK (plan_type IN ('new_store','new_drop')),
  location_id uuid NOT NULL REFERENCES org.location(id),
  source_location_id uuid NOT NULL REFERENCES org.location(id),
  season_id uuid REFERENCES pim.season(id),
  drop_release_id uuid REFERENCES pim.drop_release(id),
  demand_basis_note text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','converted','cancelled')),
  approved_by uuid, approved_at timestamptz,
  transfer_id uuid REFERENCES inv.transfer_order(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (location_id <> source_location_id)
);
CREATE INDEX IF NOT EXISTS allocation_plan_loc_idx ON rpl.allocation_plan (location_id, status);

CREATE TABLE IF NOT EXISTS rpl.allocation_plan_line (
  id uuid PRIMARY KEY,
  plan_id uuid NOT NULL REFERENCES rpl.allocation_plan(id) ON DELETE CASCADE,
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  qty integer NOT NULL CHECK (qty > 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (plan_id, sku_id)
);

-- ---------- replenishment runs (§5.13, DQ 9.1-9.3) ----------
CREATE TABLE IF NOT EXISTS rpl.replenishment_run (
  id uuid PRIMARY KEY,
  run_no varchar(30) NOT NULL UNIQUE,
  run_at timestamptz NOT NULL DEFAULT now(),
  trigger text NOT NULL DEFAULT 'manual' CHECK (trigger IN ('scheduled','manual')),
  source_location_id uuid NOT NULL REFERENCES org.location(id),
  ranking_window_days smallint NOT NULL DEFAULT 28 CHECK (ranking_window_days > 0),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','converted','discarded')),
  note text,
  approved_by uuid, approved_at timestamptz,
  converted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS replenishment_run_src_idx ON rpl.replenishment_run (source_location_id, status);

CREATE TABLE IF NOT EXISTS rpl.replenishment_line (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES rpl.replenishment_run(id) ON DELETE CASCADE,
  location_id uuid NOT NULL REFERENCES org.location(id),
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  style_id uuid REFERENCES pim.style(id),
  on_hand integer NOT NULL,
  in_transit integer NOT NULL,
  min_qty integer NOT NULL,
  max_qty integer NOT NULL,
  need_qty integer NOT NULL CHECK (need_qty >= 0),
  warehouse_free integer NOT NULL,
  sales_rank integer NOT NULL CHECK (sales_rank >= 1),
  units_sold_window integer NOT NULL DEFAULT 0,
  style_units_sold_window integer NOT NULL DEFAULT 0,
  proposed_qty integer NOT NULL CHECK (proposed_qty >= 0),
  approved_qty integer CHECK (approved_qty >= 0),
  reason_trace jsonb NOT NULL,
  transfer_id uuid REFERENCES inv.transfer_order(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (run_id, location_id, sku_id)
);
CREATE INDEX IF NOT EXISTS replenishment_line_loc_idx ON rpl.replenishment_line (location_id, sku_id);

-- ---------- sales history (best-seller ranking, DQ 9.2) ----------
-- Net units sold per store and SKU per business day, filled from POS / OMS / RTN events (and history imports) through
-- RPL's sales-history port. style_id is copied from PIM at record time for the style fallback ranking.
CREATE TABLE IF NOT EXISTS rpl.sales_history (
  id uuid PRIMARY KEY,
  location_id uuid NOT NULL REFERENCES org.location(id),
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  style_id uuid REFERENCES pim.style(id),
  business_date date NOT NULL,
  qty integer NOT NULL,
  source_type varchar(60) NOT NULL,
  source_ref varchar(120) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_type, source_ref, location_id, sku_id)
);
CREATE INDEX IF NOT EXISTS sales_history_sku_idx ON rpl.sales_history (sku_id, location_id, business_date);
CREATE INDEX IF NOT EXISTS sales_history_style_idx ON rpl.sales_history (style_id, location_id, business_date);

-- ---------- permissions and grants (§4.10 (f), §11.3 row "Replenishment / allocation") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:rpl.view'), 'rpl.view', 'View stock norms, allocation plans, replenishment runs and reports', false),
  (public.enzi_seed_uuid('perm:rpl.norm.manage'), 'rpl.norm.manage', 'Maintain store stock norms (min / max) and supply sources', false),
  (public.enzi_seed_uuid('perm:rpl.plan.manage'), 'rpl.plan.manage', 'Create and edit opening allocation plans', false),
  (public.enzi_seed_uuid('perm:rpl.plan.approve'), 'rpl.plan.approve', 'Approve allocation plans into transfer orders', false),
  (public.enzi_seed_uuid('perm:rpl.run.manage'), 'rpl.run.manage', 'Start replenishment runs, edit proposals, import sales history', false),
  (public.enzi_seed_uuid('perm:rpl.run.approve'), 'rpl.run.approve', 'Approve or discard replenishment runs (creates transfer orders)', false),
  (public.enzi_seed_uuid('perm:rpl.similar.view'), 'rpl.similar.view', 'Similar-item suggestions when a SKU is unavailable', false)
ON CONFLICT (code) DO NOTHING;

-- Merchandiser: C M A (§11.3, OD-40 default).
SELECT public.enzi_grant('MERCHANDISER', ARRAY['rpl.view','rpl.norm.manage','rpl.plan.manage','rpl.plan.approve',
  'rpl.run.manage','rpl.run.approve','rpl.similar.view']);
-- V: Founder, warehouse, HO inventory, stores (§11.3; Store Manager "View" in §4.10 (f)).
SELECT public.enzi_grant(code, ARRAY['rpl.view','rpl.similar.view'])
FROM iam.role WHERE code IN ('FOUNDER','LEADERSHIP_VIEWER','WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR',
  'HO_INVENTORY_CONTROLLER','STORE_MANAGER','STORE_STAFF');
-- Similar items are used by POS and online when a SKU is unavailable (DQ 9.12).
SELECT public.enzi_grant(code, ARRAY['rpl.similar.view']) FROM iam.role WHERE code IN ('ECOM_OPS','CS_AGENT');
