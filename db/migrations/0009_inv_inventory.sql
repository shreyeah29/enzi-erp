-- 0009 INV: Inventory (spec §4.8, §5.10, §6.6 W6, §6.12, §10.7, §11.3, §11.4).
-- INV is the only owner of stock quantities and stock value. Bins live here (§3.4: `inv` owns bins; WMS owns
-- receipts, pick lists and packages only). Every quantity change is one append-only row in inv.stock_movement;
-- inv.stock_balance is the projection, updated in the same transaction.

-- ---------- bins ----------
CREATE TABLE IF NOT EXISTS inv.storage_bin (
  id uuid PRIMARY KEY,
  location_id uuid NOT NULL REFERENCES org.location(id),
  code varchar(30) NOT NULL,
  zone varchar(20), rack varchar(20), level varchar(20), position varchar(20),
  bin_type text NOT NULL CHECK (bin_type IN ('pick','reserve','quarantine','damaged','returns','dispatch','store_floor','store_backroom')),
  is_default boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (location_id, code)
);
-- Every location has exactly one default bin (created on first use), so the "no bin" case never arises (§5.10.2).
CREATE UNIQUE INDEX IF NOT EXISTS storage_bin_one_default ON inv.storage_bin (location_id) WHERE is_default;

-- ---------- ledger (append-only, partitioned yearly by business_date) ----------
CREATE TABLE IF NOT EXISTS inv.stock_movement (
  id uuid NOT NULL,
  movement_no bigint GENERATED ALWAYS AS IDENTITY,
  movement_type text NOT NULL CHECK (movement_type IN (
    'import_in_transit','ownership_transfer_out','ownership_transfer_in','import_receipt','qc_release','qc_reject',
    'putaway','issue_to_factory','material_purchase_receipt','consumption_at_factory','transfer_dispatch',
    'transfer_receipt','transfer_variance','sale','online_dispatch','sale_return','return_inspection','rto_receipt',
    'return_to_supplier','adjustment_gain','adjustment_loss','count_variance','status_change')),
  item_type text NOT NULL CHECK (item_type IN ('sku','material')),
  sku_id uuid REFERENCES pim.sku(id),
  material_id uuid REFERENCES pim.material(id),
  location_id uuid NOT NULL REFERENCES org.location(id),
  bin_id uuid NOT NULL REFERENCES inv.storage_bin(id),
  stock_status text NOT NULL CHECK (stock_status IN ('available','quarantine','damaged','in_transit')),
  owner_legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  qty numeric(14,3) NOT NULL CHECK (qty <> 0),
  uom varchar(10) NOT NULL,
  unit_cost numeric(18,4) NOT NULL DEFAULT 0,
  value numeric(18,4) NOT NULL DEFAULT 0,
  currency char(3) NOT NULL,
  source_type text NOT NULL,
  source_id uuid NOT NULL,
  source_line_id uuid,
  reason_code_id uuid REFERENCES org.reason_code(id),
  reversal_of_id uuid,
  posted_at timestamptz NOT NULL DEFAULT now(),
  posted_by uuid,
  business_date date NOT NULL,
  PRIMARY KEY (movement_no, business_date),
  CHECK ((item_type = 'sku' AND sku_id IS NOT NULL AND material_id IS NULL)
      OR (item_type = 'material' AND material_id IS NOT NULL AND sku_id IS NULL))
) PARTITION BY RANGE (business_date);

CREATE TABLE IF NOT EXISTS inv.stock_movement_2025 PARTITION OF inv.stock_movement FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE IF NOT EXISTS inv.stock_movement_2026 PARTITION OF inv.stock_movement FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE TABLE IF NOT EXISTS inv.stock_movement_2027 PARTITION OF inv.stock_movement FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');
CREATE TABLE IF NOT EXISTS inv.stock_movement_2028 PARTITION OF inv.stock_movement FOR VALUES FROM ('2028-01-01') TO ('2029-01-01');
CREATE TABLE IF NOT EXISTS inv.stock_movement_2029 PARTITION OF inv.stock_movement FOR VALUES FROM ('2029-01-01') TO ('2030-01-01');
CREATE TABLE IF NOT EXISTS inv.stock_movement_default PARTITION OF inv.stock_movement DEFAULT;

CREATE INDEX IF NOT EXISTS stock_movement_item_idx ON inv.stock_movement (sku_id, location_id, movement_no);
CREATE INDEX IF NOT EXISTS stock_movement_material_idx ON inv.stock_movement (material_id, location_id, movement_no) WHERE material_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_movement_source_idx ON inv.stock_movement (source_type, source_id);
CREATE INDEX IF NOT EXISTS stock_movement_id_idx ON inv.stock_movement (id);

-- Append-only: corrections are new reversing rows (CODING_STANDARDS "Database").
CREATE OR REPLACE FUNCTION inv.stock_movement_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'inv.stock_movement is append-only (% refused)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
DROP TRIGGER IF EXISTS stock_movement_no_update ON inv.stock_movement;
CREATE TRIGGER stock_movement_no_update BEFORE UPDATE OR DELETE ON inv.stock_movement
  FOR EACH ROW EXECUTE FUNCTION inv.stock_movement_immutable();

-- ---------- balances (projection) ----------
CREATE TABLE IF NOT EXISTS inv.stock_balance (
  id uuid PRIMARY KEY,
  item_type text NOT NULL CHECK (item_type IN ('sku','material')),
  sku_id uuid REFERENCES pim.sku(id),
  material_id uuid REFERENCES pim.material(id),
  location_id uuid NOT NULL REFERENCES org.location(id),
  bin_id uuid NOT NULL REFERENCES inv.storage_bin(id),
  stock_status text NOT NULL CHECK (stock_status IN ('available','quarantine','damaged','in_transit')),
  owner_legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  qty_on_hand numeric(14,3) NOT NULL DEFAULT 0,
  qty_reserved numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_reserved >= 0),
  last_movement_no bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (stock_status <> 'available' OR qty_on_hand >= 0),
  CHECK (qty_reserved <= qty_on_hand),
  CHECK ((item_type = 'sku' AND sku_id IS NOT NULL AND material_id IS NULL)
      OR (item_type = 'material' AND material_id IS NOT NULL AND sku_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_balance_key ON inv.stock_balance
  (item_type, (coalesce(sku_id, material_id)), location_id, bin_id, stock_status, owner_legal_entity_id);
CREATE INDEX IF NOT EXISTS stock_balance_sku_idx ON inv.stock_balance (sku_id, location_id) WHERE sku_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_balance_loc_idx ON inv.stock_balance (location_id, stock_status);

-- ---------- item cost (weighted average per item per legal entity) [ASM OD-45] ----------
CREATE TABLE IF NOT EXISTS inv.item_cost (
  id uuid PRIMARY KEY,
  item_type text NOT NULL CHECK (item_type IN ('sku','material')),
  sku_id uuid REFERENCES pim.sku(id),
  material_id uuid REFERENCES pim.material(id),
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  avg_unit_cost numeric(18,4) NOT NULL DEFAULT 0 CHECK (avg_unit_cost >= 0),
  qty_basis numeric(14,3) NOT NULL DEFAULT 0,
  currency char(3) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((item_type = 'sku' AND sku_id IS NOT NULL AND material_id IS NULL)
      OR (item_type = 'material' AND material_id IS NOT NULL AND sku_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS item_cost_key ON inv.item_cost (item_type, (coalesce(sku_id, material_id)), legal_entity_id);

-- Value-only revaluations (landed cost). Qty-0 ledger rows are not allowed (§5.10.4), so they are recorded here.
CREATE TABLE IF NOT EXISTS inv.cost_revaluation (
  id uuid PRIMARY KEY,
  item_type text NOT NULL CHECK (item_type IN ('sku','material')),
  sku_id uuid REFERENCES pim.sku(id),
  material_id uuid REFERENCES pim.material(id),
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  source_type text NOT NULL,
  source_id uuid NOT NULL,
  amount numeric(18,4) NOT NULL,
  qty_affected numeric(14,3) NOT NULL CHECK (qty_affected > 0),
  qty_on_hand numeric(14,3) NOT NULL,
  amount_to_stock numeric(18,4) NOT NULL,
  amount_to_cogs numeric(18,4) NOT NULL,
  avg_cost_before numeric(18,4) NOT NULL,
  avg_cost_after numeric(18,4) NOT NULL,
  currency char(3) NOT NULL,
  posted_at timestamptz NOT NULL DEFAULT now(),
  posted_by uuid
);

-- ---------- reservations ----------
CREATE TABLE IF NOT EXISTS inv.reservation (
  id uuid PRIMARY KEY,
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  location_id uuid NOT NULL REFERENCES org.location(id),
  qty integer NOT NULL CHECK (qty > 0),
  qty_consumed integer NOT NULL DEFAULT 0 CHECK (qty_consumed >= 0),
  source_type text NOT NULL CHECK (source_type IN ('online_order_line','transfer_line')),
  source_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','consumed','released','expired')),
  expires_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS reservation_active_source ON inv.reservation (source_type, source_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS reservation_expiry_idx ON inv.reservation (expires_at) WHERE status = 'active';

-- Which balance rows (bins) hold a reservation; keeps stock_balance.qty_reserved exact per bin.
CREATE TABLE IF NOT EXISTS inv.reservation_allocation (
  reservation_id uuid NOT NULL REFERENCES inv.reservation(id),
  balance_id uuid NOT NULL REFERENCES inv.stock_balance(id),
  qty integer NOT NULL CHECK (qty > 0),
  PRIMARY KEY (reservation_id, balance_id)
);

-- ---------- online availability rules ----------
CREATE TABLE IF NOT EXISTS inv.availability_rule (
  id uuid PRIMARY KEY,
  scope_type text NOT NULL CHECK (scope_type IN ('global','category','style','sku')),
  scope_id uuid,
  online_buffer_qty integer NOT NULL CHECK (online_buffer_qty >= 0),
  valid_from timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((scope_type = 'global') = (scope_id IS NULL))
);
-- Default global buffer = 2 [OWN DQ 7.4] (AC-34).
INSERT INTO inv.availability_rule (id, scope_type, scope_id, online_buffer_qty, valid_from)
VALUES (public.enzi_seed_uuid('inv-avail:global'), 'global', NULL, 2, '2020-01-01')
ON CONFLICT (id) DO NOTHING;

-- Small INV settings (thresholds). Values are configuration, not code.
CREATE TABLE IF NOT EXISTS inv.setting (
  key varchar(60) PRIMARY KEY,
  value jsonb NOT NULL,
  description varchar(200),
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid
);
INSERT INTO inv.setting (key, value, description) VALUES
  ('count_variance_exception_value', '0', 'Count variance value (functional currency) above which a stock_difference exception is raised [ASM]'),
  ('reservation_default_ttl_minutes', '2880', 'Default reservation expiry when the caller gives none [ASM]')
ON CONFLICT (key) DO NOTHING;

-- ---------- transfers ----------
CREATE SEQUENCE IF NOT EXISTS inv.transfer_seq START 1;
CREATE TABLE IF NOT EXISTS inv.transfer_order (
  id uuid PRIMARY KEY,
  transfer_no varchar(30) NOT NULL UNIQUE,
  from_location_id uuid NOT NULL REFERENCES org.location(id),
  to_location_id uuid NOT NULL REFERENCES org.location(id),
  transfer_type text NOT NULL CHECK (transfer_type IN ('replenishment','opening_allocation','store_to_store','return_to_warehouse','rto_return')),
  source_type text,
  source_id uuid,
  planned_dispatch_date date,
  tax_document_id uuid,
  eway_bill_id uuid,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','picking','dispatched','received','received_with_variance','closed','cancelled')),
  note text,
  approved_by uuid, approved_at timestamptz,
  dispatched_by uuid, dispatched_at timestamptz,
  received_by uuid, received_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (from_location_id <> to_location_id)
);
CREATE INDEX IF NOT EXISTS transfer_order_to_idx ON inv.transfer_order (to_location_id, status);
CREATE INDEX IF NOT EXISTS transfer_order_from_idx ON inv.transfer_order (from_location_id, status);

CREATE TABLE IF NOT EXISTS inv.transfer_order_line (
  id uuid PRIMARY KEY,
  transfer_id uuid NOT NULL REFERENCES inv.transfer_order(id) ON DELETE CASCADE,
  line_no smallint NOT NULL,
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  qty_requested integer NOT NULL CHECK (qty_requested > 0),
  qty_picked integer CHECK (qty_picked >= 0),
  qty_dispatched integer CHECK (qty_dispatched >= 0),
  qty_received integer CHECK (qty_received >= 0),
  qty_variance integer GENERATED ALWAYS AS (qty_received - qty_dispatched) STORED,
  variance_reason_code_id uuid REFERENCES org.reason_code(id),
  variance_resolved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (transfer_id, line_no),
  UNIQUE (transfer_id, sku_id)
);

-- ---------- counts ----------
CREATE SEQUENCE IF NOT EXISTS inv.count_seq START 1;
CREATE TABLE IF NOT EXISTS inv.count_plan (
  id uuid PRIMARY KEY,
  count_no varchar(30) NOT NULL UNIQUE,
  location_id uuid NOT NULL REFERENCES org.location(id),
  count_type text NOT NULL CHECK (count_type IN ('section_weekly','full_quarterly','bin_cycle','adhoc')),
  scope_json jsonb NOT NULL DEFAULT '{}',
  scheduled_on date NOT NULL,
  snapshot_movement_no bigint,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','in_progress','counted','reviewed','posted','cancelled')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  started_at timestamptz, counted_at timestamptz,
  reviewed_by uuid, reviewed_at timestamptz, review_note text,
  posted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS count_plan_loc_idx ON inv.count_plan (location_id, status);

CREATE TABLE IF NOT EXISTS inv.count_line (
  id uuid PRIMARY KEY,
  plan_id uuid NOT NULL REFERENCES inv.count_plan(id) ON DELETE CASCADE,
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  bin_id uuid NOT NULL REFERENCES inv.storage_bin(id),
  snapshot_qty integer NOT NULL DEFAULT 0,
  counted_qty integer CHECK (counted_qty >= 0),
  movements_since_snapshot integer NOT NULL DEFAULT 0,
  variance integer GENERATED ALWAYS AS (counted_qty - (snapshot_qty + movements_since_snapshot)) STORED,
  unit_cost numeric(18,4),
  recount_requested boolean NOT NULL DEFAULT false,
  counted_by uuid REFERENCES iam."user"(id),
  counted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (plan_id, sku_id, bin_id)
);

-- ---------- adjustments ----------
CREATE SEQUENCE IF NOT EXISTS inv.adjustment_seq START 1;
CREATE TABLE IF NOT EXISTS inv.adjustment (
  id uuid PRIMARY KEY,
  adjustment_no varchar(30) NOT NULL UNIQUE,
  location_id uuid NOT NULL REFERENCES org.location(id),
  reason_code_id uuid NOT NULL REFERENCES org.reason_code(id),
  note text,
  requested_by uuid NOT NULL REFERENCES iam."user"(id),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','posted','rejected')),
  approved_by uuid, approved_at timestamptz,
  posted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (status NOT IN ('approved','posted') OR approval_request_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS adjustment_loc_idx ON inv.adjustment (location_id, status);

CREATE TABLE IF NOT EXISTS inv.adjustment_line (
  id uuid PRIMARY KEY,
  adjustment_id uuid NOT NULL REFERENCES inv.adjustment(id) ON DELETE CASCADE,
  line_no smallint NOT NULL,
  item_type text NOT NULL CHECK (item_type IN ('sku','material')),
  sku_id uuid REFERENCES pim.sku(id),
  material_id uuid REFERENCES pim.material(id),
  bin_id uuid REFERENCES inv.storage_bin(id),
  stock_status text NOT NULL DEFAULT 'available' CHECK (stock_status IN ('available','quarantine','damaged')),
  qty_delta numeric(14,3) NOT NULL CHECK (qty_delta <> 0),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (adjustment_id, line_no),
  CHECK ((item_type = 'sku' AND sku_id IS NOT NULL AND material_id IS NULL)
      OR (item_type = 'material' AND material_id IS NOT NULL AND sku_id IS NULL))
);

-- ---------- reason codes for transfer differences ----------
INSERT INTO org.reason_code (id, domain, code, description, requires_note) VALUES
  (public.enzi_seed_uuid('rc:discrepancy:TRANSIT_LOSS'), 'discrepancy', 'TRANSIT_LOSS', 'Short received: lost in transit', true),
  (public.enzi_seed_uuid('rc:discrepancy:MISPICK'), 'discrepancy', 'MISPICK', 'Picked or packed wrongly at source', true),
  (public.enzi_seed_uuid('rc:discrepancy:EXCESS'), 'discrepancy', 'EXCESS', 'Excess received', false)
ON CONFLICT (domain, code) DO NOTHING;

-- ---------- permissions and grants (§4.8 (f), §11.3 rows "Stock enquiry", "Stock adjustments", "Counts", "Transfers") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:inv.stock.view'), 'inv.stock.view', 'View stock, balances and movements', false),
  (public.enzi_seed_uuid('perm:inv.stock.group_enquiry'), 'inv.stock.group_enquiry', 'Group stock enquiry: one SKU at all stores and the warehouse', false),
  (public.enzi_seed_uuid('perm:inv.stock.status_change'), 'inv.stock.status_change', 'Move stock between statuses (e.g. to damaged)', false),
  (public.enzi_seed_uuid('perm:inv.valuation.view'), 'inv.valuation.view', 'View item costs and stock value', false),
  (public.enzi_seed_uuid('perm:inv.bin.manage'), 'inv.bin.manage', 'Create and block storage bins', false),
  (public.enzi_seed_uuid('perm:inv.availability.manage'), 'inv.availability.manage', 'Maintain online availability buffers', false),
  (public.enzi_seed_uuid('perm:inv.transfer.view'), 'inv.transfer.view', 'View transfers', false),
  (public.enzi_seed_uuid('perm:inv.transfer.create'), 'inv.transfer.create', 'Create transfer orders', false),
  (public.enzi_seed_uuid('perm:inv.transfer.approve'), 'inv.transfer.approve', 'Approve or cancel transfer orders', false),
  (public.enzi_seed_uuid('perm:inv.transfer.dispatch'), 'inv.transfer.dispatch', 'Pick and dispatch transfers', false),
  (public.enzi_seed_uuid('perm:inv.transfer.receive'), 'inv.transfer.receive', 'Receive transfers by scanning', false),
  (public.enzi_seed_uuid('perm:inv.transfer.resolve'), 'inv.transfer.resolve', 'Resolve transfer variances', true),
  (public.enzi_seed_uuid('perm:inv.count.view'), 'inv.count.view', 'View count plans', false),
  (public.enzi_seed_uuid('perm:inv.count.plan'), 'inv.count.plan', 'Plan, start and cancel counts', false),
  (public.enzi_seed_uuid('perm:inv.count.enter'), 'inv.count.enter', 'Enter blind counts', false),
  (public.enzi_seed_uuid('perm:inv.count.review'), 'inv.count.review', 'Review count variances and request recounts', false),
  (public.enzi_seed_uuid('perm:inv.count.post'), 'inv.count.post', 'Submit count variances for posting', true),
  (public.enzi_seed_uuid('perm:inv.adjustment.view'), 'inv.adjustment.view', 'View stock adjustments', false),
  (public.enzi_seed_uuid('perm:inv.adjustment.request'), 'inv.adjustment.request', 'Request a stock adjustment', false),
  (public.enzi_seed_uuid('perm:inv.adjustment.approve'), 'inv.adjustment.approve', 'Approve and post stock adjustments (HO only)', true)
ON CONFLICT (code) DO NOTHING;

-- Stock enquiry: V for every operational role (§11.3); store roles get the group enquiry (DQ 8.8).
SELECT public.enzi_grant(code, ARRAY['inv.stock.view','inv.stock.group_enquiry'])
FROM iam.role WHERE code IN ('FOUNDER','LEADERSHIP_VIEWER','DESIGNER','MERCHANDISER','SOURCING_MANAGER','SOURCING_LEAD',
  'PRODUCTION_COORDINATOR','QC_INSPECTOR','QC_MANAGER','LOGISTICS_COORDINATOR','WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR',
  'HO_INVENTORY_CONTROLLER','STORE_MANAGER','STORE_STAFF','ECOM_OPS','CS_AGENT','AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant(code, ARRAY['inv.transfer.view','inv.adjustment.view','inv.count.view'])
FROM iam.role WHERE code IN ('FOUNDER','LEADERSHIP_VIEWER','MERCHANDISER','WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR',
  'HO_INVENTORY_CONTROLLER','STORE_MANAGER','STORE_STAFF','AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant(code, ARRAY['inv.valuation.view'])
FROM iam.role WHERE code IN ('FOUNDER','HO_INVENTORY_CONTROLLER','AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant(code, ARRAY['inv.stock.status_change'])
FROM iam.role WHERE code IN ('WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR','HO_INVENTORY_CONTROLLER','STORE_MANAGER','STORE_STAFF');
-- Adjustments: store / warehouse create and submit; HO approves and posts (DQ 6.8, AC-24).
SELECT public.enzi_grant(code, ARRAY['inv.adjustment.request'])
FROM iam.role WHERE code IN ('WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR','STORE_MANAGER','HO_INVENTORY_CONTROLLER');
SELECT public.enzi_grant('HO_INVENTORY_CONTROLLER', ARRAY['inv.adjustment.approve','inv.count.plan','inv.count.review',
  'inv.count.post','inv.count.enter','inv.transfer.approve','inv.transfer.resolve','inv.bin.manage','inv.availability.manage']);
-- Counts: warehouse and store users enter counts.
SELECT public.enzi_grant(code, ARRAY['inv.count.enter'])
FROM iam.role WHERE code IN ('WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR','STORE_MANAGER','STORE_STAFF');
-- Transfers: merchandiser creates and approves, warehouse picks and dispatches, stores receive (§11.3).
SELECT public.enzi_grant('MERCHANDISER', ARRAY['inv.transfer.create','inv.transfer.approve']);
SELECT public.enzi_grant(code, ARRAY['inv.transfer.dispatch','inv.transfer.receive'])
FROM iam.role WHERE code IN ('WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR');
SELECT public.enzi_grant(code, ARRAY['inv.transfer.receive'])
FROM iam.role WHERE code IN ('STORE_MANAGER','STORE_STAFF');
SELECT public.enzi_grant(code, ARRAY['inv.bin.manage']) FROM iam.role WHERE code IN ('WAREHOUSE_SUPERVISOR');
SELECT public.enzi_grant(code, ARRAY['inv.availability.manage']) FROM iam.role WHERE code IN ('ECOM_OPS');
