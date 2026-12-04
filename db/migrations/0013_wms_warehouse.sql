-- 0013 WMS: Warehouse Operations (spec §4.9, §5.12, §6.4 W4 receiving, §6.6 W6 pick/pack/dispatch, §8.2, §8.4).
-- WMS owns receipts, putaway tasks, pick lists, packages and manifests. Bins and every stock quantity stay in INV:
-- each physical step posts through INV's StockService / TransferService (§3.4, §4.9 (d)).

CREATE SCHEMA IF NOT EXISTS wms;

CREATE SEQUENCE IF NOT EXISTS wms.receipt_seq START 1;
CREATE SEQUENCE IF NOT EXISTS wms.discrepancy_seq START 1;
CREATE SEQUENCE IF NOT EXISTS wms.putaway_seq START 1;
CREATE SEQUENCE IF NOT EXISTS wms.pick_list_seq START 1;
CREATE SEQUENCE IF NOT EXISTS wms.package_seq START 1;
CREATE SEQUENCE IF NOT EXISTS wms.manifest_seq START 1;

-- ---------- inbound receipts (GRN) ----------
CREATE TABLE IF NOT EXISTS wms.inbound_receipt (
  id uuid PRIMARY KEY,
  receipt_no varchar(30) NOT NULL UNIQUE,
  location_id uuid NOT NULL REFERENCES org.location(id),
  source_type text NOT NULL CHECK (source_type IN ('shipment','transfer','customer_return','rto','material_po')),
  -- An LGX shipment, a SRC purchase order, an RTN return or an OMS fulfilment. No FK: LGX / RTN / OMS are not built.
  source_id uuid NOT NULL,
  source_ref varchar(60),
  -- Where the goods sit in transit (owner IN after customs, §5.10.4 import_receipt). Null = no in-transit leg.
  in_transit_location_id uuid REFERENCES org.location(id),
  quarantine_bin_id uuid NOT NULL REFERENCES inv.storage_bin(id),
  damaged_bin_id uuid NOT NULL REFERENCES inv.storage_bin(id),
  expected_cartons integer CHECK (expected_cartons >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','receiving','completed','completed_with_variance')),
  inspection_status text NOT NULL DEFAULT 'pending' CHECK (inspection_status IN ('pending','released')),
  note text,
  completed_by uuid, completed_at timestamptz,
  released_by uuid, released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS inbound_receipt_loc_idx ON wms.inbound_receipt (location_id, status);
CREATE INDEX IF NOT EXISTS inbound_receipt_source_idx ON wms.inbound_receipt (source_type, source_id);

CREATE TABLE IF NOT EXISTS wms.inbound_receipt_line (
  id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL REFERENCES wms.inbound_receipt(id) ON DELETE CASCADE,
  line_no smallint NOT NULL,
  sku_id uuid REFERENCES pim.sku(id),
  material_id uuid REFERENCES pim.material(id),
  po_line_id uuid REFERENCES src.po_line(id),
  qty_expected numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_expected >= 0),
  -- Everything physically received (good + damaged).
  qty_received numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  qty_damaged numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_damaged >= 0),
  qty_excess numeric(14,3) GENERATED ALWAYS AS (greatest(qty_received - qty_expected, 0)) STORED,
  qty_short numeric(14,3) GENERATED ALWAYS AS (greatest(qty_expected - qty_received, 0)) STORED,
  unit_cost numeric(18,4) CHECK (unit_cost >= 0),
  -- The quarantine bin the good units were received into.
  bin_id uuid REFERENCES inv.storage_bin(id),
  qty_released numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_released >= 0),
  qty_rejected numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_rejected >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (receipt_id, line_no),
  CHECK ((sku_id IS NULL) <> (material_id IS NULL)),
  CHECK (qty_damaged <= qty_received),
  CHECK (qty_released + qty_rejected <= qty_received - qty_damaged)
);
CREATE UNIQUE INDEX IF NOT EXISTS receipt_line_po_line_uq ON wms.inbound_receipt_line (receipt_id, po_line_id) WHERE po_line_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS receipt_line_sku_uq ON wms.inbound_receipt_line (receipt_id, sku_id) WHERE sku_id IS NOT NULL AND po_line_id IS NULL;

-- Every handheld scan (cartons and units), append-only.
CREATE TABLE IF NOT EXISTS wms.receipt_scan (
  id uuid PRIMARY KEY,
  receipt_id uuid NOT NULL REFERENCES wms.inbound_receipt(id) ON DELETE CASCADE,
  receipt_line_id uuid NOT NULL REFERENCES wms.inbound_receipt_line(id) ON DELETE CASCADE,
  barcode varchar(50),
  carton_no varchar(40),
  qty numeric(14,3) NOT NULL CHECK (qty > 0),
  damaged boolean NOT NULL DEFAULT false,
  scanned_by uuid,
  scanned_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS receipt_scan_receipt_idx ON wms.receipt_scan (receipt_id);

-- Shipped ≠ received: short, damaged or excess per line, with photos, kept open until resolved (§4.6, DQ 5.8, AC-21).
-- [ASM] LGX owns lgx.discrepancy and the carrier claim; until LGX exists WMS keeps the receipt-side record and raises
-- the CTL exception itself, and publishes wms.discrepancy.raised for LGX to pick up.
CREATE TABLE IF NOT EXISTS wms.receipt_discrepancy (
  id uuid PRIMARY KEY,
  discrepancy_no varchar(30) NOT NULL UNIQUE,
  receipt_id uuid NOT NULL REFERENCES wms.inbound_receipt(id),
  receipt_line_id uuid NOT NULL REFERENCES wms.inbound_receipt_line(id),
  discrepancy_type text NOT NULL CHECK (discrepancy_type IN ('short','damaged','excess')),
  qty numeric(14,3) NOT NULL CHECK (qty > 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  exception_id uuid REFERENCES ctl.exception(id),
  resolution_reason_code varchar(20),
  resolution_note text,
  resolved_by uuid, resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (receipt_line_id, discrepancy_type)
);
CREATE INDEX IF NOT EXISTS receipt_discrepancy_status_idx ON wms.receipt_discrepancy (status);

-- ---------- putaway ----------
CREATE TABLE IF NOT EXISTS wms.putaway_task (
  id uuid PRIMARY KEY,
  task_no varchar(30) NOT NULL UNIQUE,
  location_id uuid NOT NULL REFERENCES org.location(id),
  receipt_line_id uuid REFERENCES wms.inbound_receipt_line(id),
  sku_id uuid REFERENCES pim.sku(id),
  material_id uuid REFERENCES pim.material(id),
  from_bin_id uuid NOT NULL REFERENCES inv.storage_bin(id),
  from_status text NOT NULL CHECK (from_status IN ('quarantine','available')),
  suggested_bin_id uuid REFERENCES inv.storage_bin(id),
  qty numeric(14,3) NOT NULL CHECK (qty > 0),
  qty_put_away numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_put_away >= 0),
  assigned_to uuid REFERENCES iam."user"(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','cancelled')),
  completed_by uuid, completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((sku_id IS NULL) <> (material_id IS NULL)),
  CHECK (qty_put_away <= qty)
);
CREATE INDEX IF NOT EXISTS putaway_task_loc_idx ON wms.putaway_task (location_id, status);

-- One confirmation per handheld scan (a task may be put away into several bins).
CREATE TABLE IF NOT EXISTS wms.putaway_confirmation (
  id uuid PRIMARY KEY,
  putaway_task_id uuid REFERENCES wms.putaway_task(id),
  location_id uuid NOT NULL REFERENCES org.location(id),
  sku_id uuid REFERENCES pim.sku(id),
  material_id uuid REFERENCES pim.material(id),
  from_bin_id uuid NOT NULL REFERENCES inv.storage_bin(id),
  to_bin_id uuid NOT NULL REFERENCES inv.storage_bin(id),
  qty numeric(14,3) NOT NULL CHECK (qty > 0),
  done_by uuid,
  done_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- picking (generic: the source is a transfer order or an online fulfilment) ----------
CREATE TABLE IF NOT EXISTS wms.pick_list (
  id uuid PRIMARY KEY,
  pick_list_no varchar(30) NOT NULL UNIQUE,
  location_id uuid NOT NULL REFERENCES org.location(id),
  purpose text NOT NULL CHECK (purpose IN ('online','transfer')),
  -- Single-source lists (one transfer order); null for multi-order online waves (the tasks carry the sources).
  source_type varchar(40),
  source_id uuid,
  assigned_to uuid REFERENCES iam."user"(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','completed','cancelled')),
  started_at timestamptz,
  completed_by uuid, completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS pick_list_loc_idx ON wms.pick_list (location_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS pick_list_one_active_source ON wms.pick_list (source_type, source_id)
  WHERE source_id IS NOT NULL AND status <> 'cancelled';

CREATE TABLE IF NOT EXISTS wms.pick_task (
  id uuid PRIMARY KEY,
  pick_list_id uuid NOT NULL REFERENCES wms.pick_list(id) ON DELETE CASCADE,
  seq smallint NOT NULL,
  source_type varchar(40) NOT NULL,           -- inv.transfer_order | oms.fulfilment
  source_id uuid NOT NULL,
  source_line_id uuid NOT NULL,               -- transfer line | order line
  reservation_id uuid NOT NULL REFERENCES inv.reservation(id),
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  bin_id uuid NOT NULL REFERENCES inv.storage_bin(id),
  qty_to_pick integer NOT NULL CHECK (qty_to_pick > 0),
  qty_picked integer NOT NULL DEFAULT 0 CHECK (qty_picked >= 0),
  picked_by uuid, picked_at timestamptz,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','picked','short','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (pick_list_id, seq),
  CHECK (qty_picked <= qty_to_pick)
);
CREATE INDEX IF NOT EXISTS pick_task_source_idx ON wms.pick_task (source_type, source_id);

-- ---------- packing, dispatch and manifests ----------
CREATE TABLE IF NOT EXISTS wms.manifest (
  id uuid PRIMARY KEY,
  manifest_no varchar(30) NOT NULL UNIQUE,
  location_id uuid NOT NULL REFERENCES org.location(id),
  courier_code varchar(40) NOT NULL,
  file_id uuid REFERENCES doc.file_object(id),
  package_count integer NOT NULL DEFAULT 0,
  handed_over_by uuid, handed_over_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS wms.package (
  id uuid PRIMARY KEY,
  package_no varchar(30) NOT NULL UNIQUE,
  location_id uuid NOT NULL REFERENCES org.location(id),
  package_type text NOT NULL CHECK (package_type IN ('parcel','carton')),
  pick_list_id uuid NOT NULL REFERENCES wms.pick_list(id),
  fulfilment_id uuid,                                   -- OMS (not built): uuid only
  transfer_order_id uuid REFERENCES inv.transfer_order(id),
  weight_kg numeric(10,3) CHECK (weight_kg > 0),
  dims_cm varchar(30),
  courier_code varchar(40),
  courier_awb varchar(60),
  label_file_id uuid REFERENCES doc.file_object(id),
  manifest_id uuid REFERENCES wms.manifest(id),
  status text NOT NULL DEFAULT 'packed' CHECK (status IN ('packed','dispatched','cancelled')),
  dispatched_by uuid, dispatched_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((fulfilment_id IS NULL) <> (transfer_order_id IS NULL)),
  CHECK ((package_type = 'parcel') = (fulfilment_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS package_awb_uq ON wms.package (courier_awb) WHERE courier_awb IS NOT NULL;
CREATE INDEX IF NOT EXISTS package_transfer_idx ON wms.package (transfer_order_id) WHERE transfer_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS package_fulfilment_idx ON wms.package (fulfilment_id) WHERE fulfilment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS wms.package_line (
  id uuid PRIMARY KEY,
  package_id uuid NOT NULL REFERENCES wms.package(id) ON DELETE CASCADE,
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  source_line_id uuid NOT NULL,
  qty integer NOT NULL CHECK (qty > 0),
  UNIQUE (package_id, source_line_id)
);

-- ---------- reasons ----------
INSERT INTO org.reason_code (id, domain, code, description, requires_note) VALUES
  (public.enzi_seed_uuid('rc:discrepancy:RECEIPT_SHORT'), 'discrepancy', 'RECEIPT_SHORT', 'Receipt short against shipped', true),
  (public.enzi_seed_uuid('rc:discrepancy:RECEIPT_DAMAGED'), 'discrepancy', 'RECEIPT_DAMAGED', 'Received damaged', true)
ON CONFLICT (domain, code) DO NOTHING;

-- ---------- permissions and grants (§4.9 (f), §11.2) ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:wms.receipt.view'), 'wms.receipt.view', 'View inbound receipts and discrepancies', false),
  (public.enzi_seed_uuid('perm:wms.receipt.create'), 'wms.receipt.create', 'Create inbound receipts', false),
  (public.enzi_seed_uuid('perm:wms.receipt.scan'), 'wms.receipt.scan', 'Scan cartons and units into a receipt (handheld)', false),
  (public.enzi_seed_uuid('perm:wms.receipt.complete'), 'wms.receipt.complete', 'Complete a receipt that matches what was expected', false),
  (public.enzi_seed_uuid('perm:wms.receipt.close_variance'), 'wms.receipt.close_variance', 'Close a receipt with variances (raises a CTL exception)', true),
  (public.enzi_seed_uuid('perm:wms.receipt.release'), 'wms.receipt.release', 'Receipt check: release or reject quarantined stock', false),
  (public.enzi_seed_uuid('perm:wms.discrepancy.resolve'), 'wms.discrepancy.resolve', 'Resolve receipt discrepancies', true),
  (public.enzi_seed_uuid('perm:wms.putaway.execute'), 'wms.putaway.execute', 'Put away stock and move it between bins (handheld)', false),
  (public.enzi_seed_uuid('perm:wms.task.assign'), 'wms.task.assign', 'Assign putaway and pick tasks', false),
  (public.enzi_seed_uuid('perm:wms.pick.view'), 'wms.pick.view', 'View pick lists and packages', false),
  (public.enzi_seed_uuid('perm:wms.pick.manage'), 'wms.pick.manage', 'Create, complete and cancel pick lists', false),
  (public.enzi_seed_uuid('perm:wms.pick.execute'), 'wms.pick.execute', 'Confirm picks by scanning bin and SKU (handheld)', false),
  (public.enzi_seed_uuid('perm:wms.pack.execute'), 'wms.pack.execute', 'Pack parcels and cartons, print labels', false),
  (public.enzi_seed_uuid('perm:wms.dispatch'), 'wms.dispatch', 'Dispatch packages and hand over courier manifests', false),
  (public.enzi_seed_uuid('perm:wms.report.view'), 'wms.report.view', 'Warehouse reports: backlog, productivity, manifests, bin occupancy', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant('WAREHOUSE_SUPERVISOR', ARRAY['wms.receipt.view','wms.receipt.create','wms.receipt.scan',
  'wms.receipt.complete','wms.receipt.close_variance','wms.receipt.release','wms.putaway.execute','wms.task.assign',
  'wms.pick.view','wms.pick.manage','wms.pick.execute','wms.pack.execute','wms.dispatch','wms.report.view']);
-- Operators work the handheld tasks; closing with variances and dispatch stay with the supervisor (§4.9 (f)).
SELECT public.enzi_grant('WAREHOUSE_OPERATOR', ARRAY['wms.receipt.view','wms.receipt.scan','wms.receipt.complete',
  'wms.putaway.execute','wms.pick.view','wms.pick.execute','wms.pack.execute']);
-- [ASM] QA is not built: the receipt check (release / reject) is exposed by WMS for QC staff (§6.4).
SELECT public.enzi_grant(code, ARRAY['wms.receipt.view','wms.receipt.release'])
FROM iam.role WHERE code IN ('QC_MANAGER','QC_INSPECTOR');
SELECT public.enzi_grant('LOGISTICS_COORDINATOR', ARRAY['wms.receipt.view','wms.receipt.create','wms.discrepancy.resolve']);
SELECT public.enzi_grant('HO_INVENTORY_CONTROLLER', ARRAY['wms.receipt.view','wms.discrepancy.resolve','wms.pick.view','wms.report.view']);
SELECT public.enzi_grant(code, ARRAY['wms.receipt.view','wms.pick.view','wms.report.view'])
FROM iam.role WHERE code IN ('FOUNDER','LEADERSHIP_VIEWER');
SELECT public.enzi_grant(code, ARRAY['wms.pick.view']) FROM iam.role WHERE code IN ('ECOM_OPS','MERCHANDISER');
