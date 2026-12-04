-- 0015 LGX Logistics & Import (spec §4.7, §5.11, §6.4 W4, §8.2, §8.4, §9).
-- Shipments with lines from the released quantity of one or many POs (consolidation and split, AC-17), the seven
-- shipment documents and the bill of entry (AC-18), manual tracking events and late-shipment exceptions, customs
-- entry with the SG -> IN ownership transfer at the configured transfer price (AC-19), cost charges and landed-cost
-- allocation (freight by weight, duty by value, AC-20), and receipt discrepancies with carrier claims (DQ 5.8).

CREATE SEQUENCE IF NOT EXISTS lgx.shipment_seq;

-- ---------- shipment (§5.11) ----------
CREATE TABLE IF NOT EXISTS lgx.shipment (
  id uuid PRIMARY KEY,
  shipment_no varchar(40) NOT NULL UNIQUE,
  mode text NOT NULL CHECK (mode IN ('sea','air','courier')),
  is_urgent boolean NOT NULL DEFAULT false,
  origin_country char(2),
  origin_port varchar(60),
  destination_port varchar(60),
  destination_location_id uuid NOT NULL REFERENCES org.location(id),   -- India warehouse
  in_transit_location_id uuid NOT NULL REFERENCES org.location(id),    -- virtual in-transit location (SG-owned goods)
  forwarder_supplier_id uuid REFERENCES src.supplier(id),
  carrier_supplier_id uuid REFERENCES src.supplier(id),
  customs_broker_supplier_id uuid REFERENCES src.supplier(id),
  booking_ref varchar(60),
  bl_awb_no varchar(60),
  etd date,
  eta date,
  atd date,
  ata date,
  buyer_legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),     -- SG
  importer_legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),  -- IN [OWN DQ 1.2]
  status text NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned','booked','departed','arrived','customs_cleared','received','costed','closed','cancelled')),
  gross_weight_kg numeric(14,3),
  cartons integer CHECK (cartons IS NULL OR cartons >= 0),
  notes text,
  departed_at timestamptz,
  arrived_at timestamptz,
  cleared_at timestamptz,
  received_at timestamptz,
  costed_at timestamptz,
  closed_at timestamptz,
  cancelled_at timestamptz,
  late_flagged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (buyer_legal_entity_id <> importer_legal_entity_id),
  CHECK (eta IS NULL OR etd IS NULL OR eta >= etd)
);
CREATE INDEX IF NOT EXISTS shipment_status_idx ON lgx.shipment (status, eta);

CREATE TABLE IF NOT EXISTS lgx.shipment_line (
  id uuid PRIMARY KEY,
  shipment_id uuid NOT NULL REFERENCES lgx.shipment(id),
  line_no smallint NOT NULL CHECK (line_no > 0),
  po_id uuid NOT NULL REFERENCES src.purchase_order(id),
  po_line_id uuid NOT NULL REFERENCES src.po_line(id),
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  qty_shipped integer NOT NULL CHECK (qty_shipped > 0),   -- ≤ released − shipped (checked through SRC)
  cartons integer CHECK (cartons IS NULL OR cartons >= 0),
  gross_weight_kg numeric(14,3) CHECK (gross_weight_kg IS NULL OR gross_weight_kg > 0),
  net_weight_kg numeric(14,3) CHECK (net_weight_kg IS NULL OR net_weight_kg > 0),
  fob_unit_price numeric(18,4) NOT NULL CHECK (fob_unit_price >= 0),
  fob_value numeric(18,4) NOT NULL CHECK (fob_value >= 0),
  fob_currency char(3) NOT NULL,
  -- set at departure: the buyer's (SG) unit cost in its functional currency
  buyer_unit_cost numeric(18,4),
  -- set at clearance: intercompany price and the importer's (IN) unit cost in its functional currency
  ic_unit_price numeric(18,4),
  ic_currency char(3),
  ic_amount numeric(18,4),
  importer_unit_cost numeric(18,4),
  importer_value numeric(18,4),
  -- set by WMS receiving (§6.4); qty_received counts every unit received, qty_damaged is part of it
  qty_received integer NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  qty_damaged integer NOT NULL DEFAULT 0 CHECK (qty_damaged >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (shipment_id, line_no),
  UNIQUE (shipment_id, po_line_id),
  CHECK (qty_damaged <= qty_received)
);
CREATE INDEX IF NOT EXISTS shipment_line_po_line_idx ON lgx.shipment_line (po_line_id);

-- ---------- documents (DQ 5.5): file through doc.attachment ----------
CREATE TABLE IF NOT EXISTS lgx.shipment_document (
  id uuid PRIMARY KEY,
  shipment_id uuid NOT NULL REFERENCES lgx.shipment(id),
  doc_type text NOT NULL CHECK (doc_type IN ('commercial_invoice','packing_list','bl_awb','certificate_of_origin',
    'bill_of_entry','insurance_certificate','inspection_certificate')),
  doc_no varchar(60) NOT NULL,
  doc_date date NOT NULL,
  file_id uuid NOT NULL REFERENCES doc.file_object(id),
  attachment_id uuid REFERENCES doc.attachment(id),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (shipment_id, doc_type, doc_no)
);

-- ---------- tracking events (DQ 5.4: manual for now) ----------
CREATE TABLE IF NOT EXISTS lgx.shipment_event (
  id uuid PRIMARY KEY,
  shipment_id uuid NOT NULL REFERENCES lgx.shipment(id),
  event_code text NOT NULL CHECK (event_code IN ('booked','cargo_ready','gate_in','departed','transshipment','delayed',
    'arrived','customs_filed','customs_hold','customs_cleared','out_for_delivery','delivered','received','other')),
  event_at timestamptz NOT NULL,
  location_text varchar(120),
  note text,
  revised_eta date,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','forwarder','system')),
  entered_by uuid REFERENCES iam."user"(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS shipment_event_idx ON lgx.shipment_event (shipment_id, event_at);

-- ---------- customs entry (India, DQ 1.3, 5.3) ----------
CREATE TABLE IF NOT EXISTS lgx.customs_entry (
  id uuid PRIMARY KEY,
  shipment_id uuid NOT NULL UNIQUE REFERENCES lgx.shipment(id),
  bill_of_entry_no varchar(40) NOT NULL UNIQUE,
  be_date date NOT NULL,
  port_code varchar(20) NOT NULL,
  assessable_value_inr numeric(18,4) NOT NULL CHECK (assessable_value_inr >= 0),
  customs_fx_rate numeric(18,8) CHECK (customs_fx_rate IS NULL OR customs_fx_rate > 0),
  bcd_amount numeric(18,4) NOT NULL DEFAULT 0 CHECK (bcd_amount >= 0),
  sws_amount numeric(18,4) NOT NULL DEFAULT 0 CHECK (sws_amount >= 0),
  igst_amount numeric(18,4) NOT NULL DEFAULT 0 CHECK (igst_amount >= 0),
  other_duty_amount numeric(18,4) NOT NULL DEFAULT 0 CHECK (other_duty_amount >= 0),
  igst_recoverable boolean NOT NULL DEFAULT true,   -- [ASM OD-31] import IGST is recoverable
  duty_paid_on date,
  broker_ref varchar(60),
  -- Transfer price used at clearance (FIN setting ic.markup_pct, cost plus [ASM OD-07]) and the invoice FX rate
  transfer_price_method text CHECK (transfer_price_method IN ('cost_plus')),
  transfer_markup_pct numeric(7,4),
  ic_currency char(3),
  ic_fx_rate numeric(18,8),
  cleared_on date,
  cleared_at timestamptz,   -- ownership transfer time [OWN DQ 1.3]
  cleared_by uuid REFERENCES iam."user"(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

-- ---------- cost charges and landed cost allocation (DQ 5.3, 5.6, 5.7) ----------
CREATE TABLE IF NOT EXISTS lgx.cost_charge (
  id uuid PRIMARY KEY,
  shipment_id uuid NOT NULL REFERENCES lgx.shipment(id),
  charge_type text NOT NULL CHECK (charge_type IN ('freight','insurance','clearance','duty_bcd','duty_sws','import_igst','other')),
  amount numeric(18,4) NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL REFERENCES org.currency(code),
  charge_date date NOT NULL,
  fx_rate numeric(18,8),          -- to the importer's functional currency, fixed when allocated
  amount_inr numeric(18,4),
  payer_legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  supplier_id uuid REFERENCES src.supplier(id),
  supplier_invoice_id uuid,       -- fin.supplier_invoice (FIN links it; no FK across a parallel module)
  allocation_basis text NOT NULL CHECK (allocation_basis IN ('weight','value','qty')),
  is_recoverable_tax boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'estimated' CHECK (status IN ('estimated','actual','waived')),
  waive_note text,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','customs_entry')),
  is_adjustment boolean NOT NULL DEFAULT false,   -- entered after landed cost was finalised
  posted_at timestamptz,
  posting_id uuid,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (status <> 'waived' OR waive_note IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS cost_charge_shipment_idx ON lgx.cost_charge (shipment_id);

CREATE TABLE IF NOT EXISTS lgx.landed_cost_allocation (
  id uuid PRIMARY KEY,
  cost_charge_id uuid NOT NULL REFERENCES lgx.cost_charge(id),
  shipment_line_id uuid NOT NULL REFERENCES lgx.shipment_line(id),
  basis text NOT NULL CHECK (basis IN ('weight','value','qty')),
  basis_value numeric(18,4) NOT NULL CHECK (basis_value >= 0),
  allocated_amount_inr numeric(18,4) NOT NULL,
  posting_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (cost_charge_id, shipment_line_id)
);

-- ---------- receipts reported by WMS (idempotent per receipt) ----------
CREATE TABLE IF NOT EXISTS lgx.shipment_receipt (
  id uuid PRIMARY KEY,
  shipment_id uuid NOT NULL REFERENCES lgx.shipment(id),
  source_type varchar(60) NOT NULL,
  source_id uuid NOT NULL,
  lines jsonb NOT NULL,
  completes boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (source_type, source_id)
);

-- ---------- discrepancies and carrier claims (DQ 5.8) ----------
CREATE TABLE IF NOT EXISTS lgx.discrepancy (
  id uuid PRIMARY KEY,
  shipment_id uuid NOT NULL REFERENCES lgx.shipment(id),
  shipment_line_id uuid NOT NULL REFERENCES lgx.shipment_line(id),
  discrepancy_type text NOT NULL CHECK (discrepancy_type IN ('short','damaged','excess')),
  qty integer NOT NULL CHECK (qty > 0),
  source_type varchar(60),
  source_id uuid,
  note text,
  carrier_claim_no varchar(60),
  claim_amount numeric(18,4) CHECK (claim_amount IS NULL OR claim_amount >= 0),
  claim_currency char(3),
  settled_amount numeric(18,4) CHECK (settled_amount IS NULL OR settled_amount >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','claimed','settled','written_off','supplier_credit')),
  resolution_note text,
  resolved_by uuid REFERENCES iam."user"(id),
  resolved_at timestamptz,
  exception_id uuid REFERENCES ctl.exception(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (status <> 'claimed' OR carrier_claim_no IS NOT NULL),
  CHECK (status NOT IN ('settled','written_off','supplier_credit') OR resolution_note IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS discrepancy_shipment_idx ON lgx.discrepancy (shipment_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS discrepancy_source_uq ON lgx.discrepancy (shipment_line_id, discrepancy_type, source_type, source_id)
  WHERE source_id IS NOT NULL;

-- ---------- permissions and grants (§4.7 (f), §11.3 "Shipments, customs, landed cost") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:lgx.shipment.view'), 'lgx.shipment.view', 'View shipments, documents, customs entries and landed cost', false),
  (public.enzi_seed_uuid('perm:lgx.shipment.manage'), 'lgx.shipment.manage', 'Create shipments, lines, documents and tracking events; book, depart, arrive', false),
  (public.enzi_seed_uuid('perm:lgx.customs.manage'), 'lgx.customs.manage', 'Enter the customs entry (bill of entry and duty amounts)', false),
  (public.enzi_seed_uuid('perm:lgx.customs.clear'), 'lgx.customs.clear', 'Mark a shipment customs-cleared (ownership transfer SG -> IN)', true),
  (public.enzi_seed_uuid('perm:lgx.charge.manage'), 'lgx.charge.manage', 'Enter shipment cost charges', false),
  (public.enzi_seed_uuid('perm:lgx.charge.waive'), 'lgx.charge.waive', 'Waive an expected cost charge', true),
  (public.enzi_seed_uuid('perm:lgx.landed_cost.finalise'), 'lgx.landed_cost.finalise', 'Finalise landed cost and revalue stock', true),
  (public.enzi_seed_uuid('perm:lgx.discrepancy.manage'), 'lgx.discrepancy.manage', 'Record discrepancies, photos, carrier claims and settlements', false),
  (public.enzi_seed_uuid('perm:lgx.discrepancy.write_off'), 'lgx.discrepancy.write_off', 'Approve the write-off of a shipment discrepancy', true)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant(code, ARRAY['lgx.shipment.view'])
FROM iam.role WHERE code IN ('FOUNDER','LEADERSHIP_VIEWER','MERCHANDISER','SOURCING_MANAGER','SOURCING_LEAD','PRODUCTION_COORDINATOR',
  'QC_INSPECTOR','QC_MANAGER','LOGISTICS_COORDINATOR','WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR','HO_INVENTORY_CONTROLLER',
  'AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant('LOGISTICS_COORDINATOR', ARRAY['lgx.shipment.manage','lgx.customs.manage','lgx.customs.clear',
  'lgx.charge.manage','lgx.discrepancy.manage']);
SELECT public.enzi_grant(code, ARRAY['lgx.customs.manage','lgx.charge.manage'])
FROM iam.role WHERE code IN ('AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant('FINANCE_CONTROLLER', ARRAY['lgx.customs.clear','lgx.charge.waive','lgx.landed_cost.finalise',
  'lgx.discrepancy.write_off']);
SELECT public.enzi_grant(code, ARRAY['lgx.discrepancy.manage'])
FROM iam.role WHERE code IN ('WAREHOUSE_SUPERVISOR','HO_INVENTORY_CONTROLLER');
