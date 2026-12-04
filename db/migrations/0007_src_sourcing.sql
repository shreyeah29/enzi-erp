-- 0007 SRC Sourcing & Purchasing (spec §4.4, §5.7, §6.3, §8.2, §8.4, §11).
-- Suppliers (sites, contacts, restricted bank details), payment terms, contracts with an expiry reminder,
-- purchase orders (finished goods size matrix and materials), revisions and released/shipped/received quantity hooks.

-- ---------- payment terms ----------
CREATE TABLE IF NOT EXISTS src.payment_term (
  id uuid PRIMARY KEY,
  code varchar(20) NOT NULL UNIQUE,
  description varchar(200) NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS src.payment_term_line (
  id uuid PRIMARY KEY,
  term_id uuid NOT NULL REFERENCES src.payment_term(id),
  seq smallint NOT NULL CHECK (seq > 0),
  percent numeric(7,4) NOT NULL CHECK (percent > 0 AND percent <= 100),
  trigger text NOT NULL CHECK (trigger IN ('po_date','ex_factory','bl_date','receipt','invoice_date')),
  days_after smallint NOT NULL DEFAULT 0 CHECK (days_after >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (term_id, seq)
);

-- ---------- suppliers ----------
CREATE TABLE IF NOT EXISTS src.supplier (
  id uuid PRIMARY KEY,
  supplier_code varchar(20) NOT NULL UNIQUE CHECK (supplier_code ~ '^[A-Z0-9][A-Z0-9-]*$'),
  legal_name varchar(200) NOT NULL,
  supplier_type text NOT NULL CHECK (supplier_type IN ('factory','mill','trim_supplier','forwarder','carrier','customs_broker','courier','service')),
  country_code char(2) NOT NULL,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  payment_term_id uuid REFERENCES src.payment_term(id),
  tax_id varchar(40),
  default_incoterm varchar(10),
  sourcing_model_default text CHECK (sourcing_model_default IN ('enzi_supplies_fabric','factory_sources_fabric')),
  email varchar(200),
  status text NOT NULL DEFAULT 'prospect' CHECK (status IN ('prospect','approved','blocked','inactive')),
  legacy_capture boolean NOT NULL DEFAULT false,  -- OD-46
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS supplier_name_trgm ON src.supplier USING gin (legal_name gin_trgm_ops);

CREATE TABLE IF NOT EXISTS src.supplier_site (
  id uuid PRIMARY KEY,
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  name varchar(200) NOT NULL,
  address_line1 varchar(200),
  address_line2 varchar(200),
  city varchar(100),
  postal_code varchar(12),
  country_code char(2) NOT NULL,
  location_id uuid REFERENCES org.location(id),  -- set when the site holds ENZI-owned materials
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS supplier_site_supplier_idx ON src.supplier_site (supplier_id);
CREATE UNIQUE INDEX IF NOT EXISTS supplier_site_location_uq ON src.supplier_site (location_id) WHERE location_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS src.supplier_contact (
  id uuid PRIMARY KEY,
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  name varchar(120) NOT NULL,        -- PII
  email varchar(200),                -- PII
  phone varchar(30),                 -- PII
  role varchar(60),
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS supplier_contact_one_primary ON src.supplier_contact (supplier_id) WHERE is_primary;

-- Sourcing model per supplier × style [OWN DQ 1.4]; the supplier default applies when no row exists.
CREATE TABLE IF NOT EXISTS src.supplier_style_sourcing (
  id uuid PRIMARY KEY,
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  style_id uuid NOT NULL REFERENCES pim.style(id),
  sourcing_model text NOT NULL CHECK (sourcing_model IN ('enzi_supplies_fabric','factory_sources_fabric')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (supplier_id, style_id)
);

-- Bank details are RESTRICTED (spec §13.3): account number and IBAN are stored encrypted (AES-256-GCM token,
-- platform/iam/crypto.ts, stored as text rather than bytea because the token is base64). Maker-checker via
-- SUPPLIER_BANK_CHANGE: the verifier must differ from the requester.
CREATE TABLE IF NOT EXISTS src.supplier_bank_account (
  id uuid PRIMARY KEY,
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  bank_name varchar(120) NOT NULL,
  account_name varchar(200),
  account_no_enc text NOT NULL,
  account_no_last4 varchar(4) NOT NULL,
  swift_bic varchar(11),
  iban_enc text,
  iban_last4 varchar(4),
  currency char(3) NOT NULL REFERENCES org.currency(code),
  status text NOT NULL DEFAULT 'pending_verification'
    CHECK (status IN ('pending_verification','active','rejected','superseded')),
  requested_by uuid REFERENCES iam."user"(id),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  verified_by uuid REFERENCES iam."user"(id),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (status <> 'active' OR (verified_by IS NOT NULL AND verified_at IS NOT NULL AND verified_by <> requested_by))
);
CREATE UNIQUE INDEX IF NOT EXISTS supplier_bank_one_active ON src.supplier_bank_account (supplier_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS supplier_bank_one_pending ON src.supplier_bank_account (supplier_id) WHERE status = 'pending_verification';

-- ---------- contracts ----------
CREATE TABLE IF NOT EXISTS src.supplier_contract (
  id uuid PRIMARY KEY,
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  contract_no varchar(40) NOT NULL UNIQUE,
  start_date date NOT NULL,
  end_date date NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES iam."user"(id),
  penalty_basis text NOT NULL DEFAULT 'none' CHECK (penalty_basis IN ('per_day','per_week','none')),
  penalty_rate_pct numeric(7,4) CHECK (penalty_rate_pct IS NULL OR penalty_rate_pct >= 0),
  penalty_cap_pct numeric(7,4) CHECK (penalty_cap_pct IS NULL OR penalty_cap_pct >= 0),
  grace_days smallint NOT NULL DEFAULT 0 CHECK (grace_days >= 0),
  quality_clauses text,
  terms_file_id uuid REFERENCES doc.file_object(id),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','expired','terminated')),
  reminder_sent_at timestamptz,  -- AC-09: set once, so the reminder is sent exactly once
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (end_date >= start_date),
  CHECK (penalty_basis = 'none' OR penalty_rate_pct IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS contract_reminder_idx ON src.supplier_contract (end_date) WHERE status = 'active' AND reminder_sent_at IS NULL;

-- ---------- purchase orders ----------
CREATE TABLE IF NOT EXISTS src.purchase_order (
  id uuid PRIMARY KEY,
  po_no varchar(30) NOT NULL UNIQUE,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  contract_id uuid REFERENCES src.supplier_contract(id),
  po_type text NOT NULL CHECK (po_type IN ('finished_goods','material','service')),
  sourcing_model text CHECK (sourcing_model IN ('enzi_supplies_fabric','factory_sources_fabric')),
  po_date date NOT NULL DEFAULT current_date,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  currency_override boolean NOT NULL DEFAULT false,  -- currency differs from the supplier's; approved with the PO
  incoterm varchar(10),
  ship_to_location_id uuid NOT NULL REFERENCES org.location(id),
  payment_term_id uuid REFERENCES src.payment_term(id),
  ex_factory_date date,
  grace_days smallint NOT NULL DEFAULT 0 CHECK (grace_days >= 0),  -- PRD: late when forecast > ex-factory + grace
  qty_tolerance_pct numeric(7,4) NOT NULL DEFAULT 0 CHECK (qty_tolerance_pct >= 0 AND qty_tolerance_pct <= 100),
  total_amount numeric(18,4) NOT NULL DEFAULT 0,
  legacy_capture boolean NOT NULL DEFAULT false,  -- OD-46
  revision_no integer NOT NULL DEFAULT 0,
  notes text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','issued','in_production',
                                                         'partially_shipped','shipped','closed','cancelled')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  approved_by uuid REFERENCES iam."user"(id),
  approved_at timestamptz,
  issued_at timestamptz,
  document_file_id uuid REFERENCES doc.file_object(id),
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (po_type = 'service' OR ex_factory_date IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS po_supplier_idx ON src.purchase_order (supplier_id, status);
CREATE INDEX IF NOT EXISTS po_ex_factory_idx ON src.purchase_order (ex_factory_date) WHERE status NOT IN ('closed','cancelled','shipped');

CREATE TABLE IF NOT EXISTS src.po_line (
  id uuid PRIMARY KEY,
  po_id uuid NOT NULL REFERENCES src.purchase_order(id),
  line_no integer NOT NULL CHECK (line_no > 0),
  sku_id uuid REFERENCES pim.sku(id),
  style_colour_id uuid REFERENCES pim.style_colour(id),  -- FG: price is held per style colour
  material_id uuid REFERENCES pim.material(id),
  tech_pack_id uuid,  -- FG: released tech pack version at approval; FK added when DEV exists
  description varchar(200),
  qty_ordered numeric(14,3) NOT NULL CHECK (qty_ordered > 0),
  uom varchar(10) NOT NULL REFERENCES org.uom(code),
  base_uom varchar(10) REFERENCES org.uom(code),
  qty_base numeric(14,3),
  qty_conversions jsonb NOT NULL DEFAULT '{}',  -- AC-10: material quantity in other UOMs (e.g. KG, ROLL)
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0),
  ex_factory_date date,
  qty_tolerance_pct numeric(7,4) NOT NULL DEFAULT 0,
  qty_released numeric(14,3) NOT NULL DEFAULT 0,
  qty_shipped numeric(14,3) NOT NULL DEFAULT 0,
  qty_received numeric(14,3) NOT NULL DEFAULT 0,
  qty_cancelled numeric(14,3) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_production','partially_shipped','shipped','closed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (po_id, line_no),
  CHECK ((sku_id IS NOT NULL)::int + (material_id IS NOT NULL)::int <= 1),
  CHECK (sku_id IS NULL OR style_colour_id IS NOT NULL),
  CHECK (qty_released >= 0 AND qty_shipped >= 0 AND qty_received >= 0 AND qty_cancelled >= 0),
  -- AC-14 backstop: shipped ≤ released ≤ ordered × (1 + tolerance)
  CHECK (qty_shipped <= qty_released),
  CHECK (qty_released <= qty_ordered * (1 + qty_tolerance_pct / 100)),
  CHECK (qty_cancelled <= qty_ordered)
);
CREATE UNIQUE INDEX IF NOT EXISTS po_line_sku_uq ON src.po_line (po_id, sku_id) WHERE sku_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS po_line_style_colour_idx ON src.po_line (style_colour_id);

-- Quantity movements reported by QA (released), LGX (shipped) and WMS (received). One row per source document and
-- line makes the hooks idempotent when an event is delivered twice.
CREATE TABLE IF NOT EXISTS src.po_line_movement (
  id uuid PRIMARY KEY,
  po_line_id uuid NOT NULL REFERENCES src.po_line(id),
  kind text NOT NULL CHECK (kind IN ('released','shipped','received')),
  qty numeric(14,3) NOT NULL CHECK (qty <> 0),
  source_type varchar(60) NOT NULL,
  source_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  UNIQUE (po_line_id, kind, source_type, source_id)
);

CREATE TABLE IF NOT EXISTS src.po_revision (
  id uuid PRIMARY KEY,
  po_id uuid NOT NULL REFERENCES src.purchase_order(id),
  revision_no integer NOT NULL CHECK (revision_no > 0),
  change_type text NOT NULL CHECK (change_type IN ('qty','date','price','line_add','cancel','header')),
  before jsonb NOT NULL DEFAULT '{}',
  after jsonb NOT NULL DEFAULT '{}',
  reason_code_id uuid REFERENCES org.reason_code(id),
  note text,
  status text NOT NULL DEFAULT 'applied' CHECK (status IN ('pending_approval','applied','rejected','cancelled')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  requested_by uuid REFERENCES iam."user"(id),
  applied_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (po_id, revision_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS po_revision_one_pending ON src.po_revision (po_id) WHERE status = 'pending_approval';

-- ---------- foreign keys left open by earlier migrations ----------
ALTER TABLE org.location DROP CONSTRAINT IF EXISTS location_supplier_fk;
ALTER TABLE org.location ADD CONSTRAINT location_supplier_fk FOREIGN KEY (supplier_id) REFERENCES src.supplier(id) NOT VALID;
ALTER TABLE pim.material DROP CONSTRAINT IF EXISTS material_default_supplier_fk;
ALTER TABLE pim.material ADD CONSTRAINT material_default_supplier_fk FOREIGN KEY (default_supplier_id) REFERENCES src.supplier(id) NOT VALID;
DO $$
BEGIN
  -- dev.sample arrives with the DEV migration (0006), which may or may not be applied before this one.
  IF to_regclass('dev.sample') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'dev' AND table_name = 'sample' AND column_name = 'supplier_id') THEN
    ALTER TABLE dev.sample DROP CONSTRAINT IF EXISTS sample_supplier_fk;
    ALTER TABLE dev.sample ADD CONSTRAINT sample_supplier_fk FOREIGN KEY (supplier_id) REFERENCES src.supplier(id) NOT VALID;  -- rows from before SRC existed are not checked
  END IF;
END $$;

-- ---------- reference data ----------
INSERT INTO org.reason_code (id, domain, code, description, requires_note) VALUES
  (public.enzi_seed_uuid('rc:po_change:SUPPLIER_REQUEST'), 'po_change', 'SUPPLIER_REQUEST', 'Requested by the supplier', true),
  (public.enzi_seed_uuid('rc:po_change:DEMAND_CHANGE'), 'po_change', 'DEMAND_CHANGE', 'Demand changed', false),
  (public.enzi_seed_uuid('rc:po_change:CORRECTION'), 'po_change', 'CORRECTION', 'Data entry correction', true),
  (public.enzi_seed_uuid('rc:po_change:NEGOTIATION'), 'po_change', 'NEGOTIATION', 'Price renegotiated', false),
  (public.enzi_seed_uuid('rc:cancellation:DEMAND_CHANGE'), 'cancellation', 'DEMAND_CHANGE', 'Demand changed', false),
  (public.enzi_seed_uuid('rc:cancellation:SUPPLIER_FAILURE'), 'cancellation', 'SUPPLIER_FAILURE', 'Supplier cannot deliver', true),
  (public.enzi_seed_uuid('rc:cancellation:QUALITY'), 'cancellation', 'QUALITY', 'Quality problem', true)
ON CONFLICT (domain, code) DO NOTHING;

INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status) VALUES
  (public.enzi_seed_uuid('tpl:SRC_CONTRACT_EXPIRING:email'), 'SRC_CONTRACT_EXPIRING', 'email', 'Contract {{contractNo}} ends on {{endDate}}',
   'Supplier contract {{contractNo}} with {{supplier}} ends on {{endDate}} ({{days}} days). Renew or plan the replacement.',
   '["contractNo","supplier","endDate","days"]', 'transactional', 'approved'),
  (public.enzi_seed_uuid('tpl:SRC_PO_ISSUED:email'), 'SRC_PO_ISSUED', 'email', 'Purchase order {{poNo}} from {{buyer}}',
   'Please find purchase order {{poNo}} (revision {{revision}}), total {{currency}} {{total}}, ex-factory {{exFactory}}. Document: {{documentName}}.',
   '["poNo","buyer","revision","currency","total","exFactory","documentName"]', 'transactional', 'approved')
ON CONFLICT (code, channel, locale) DO NOTHING;

-- ---------- permissions and grants (§11.3 "Suppliers, contracts", "Supplier bank details", "Purchase orders") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:src.supplier.view'), 'src.supplier.view', 'View suppliers, terms and contracts', false),
  (public.enzi_seed_uuid('perm:src.supplier.manage'), 'src.supplier.manage', 'Create and edit suppliers, payment terms and contracts', false),
  (public.enzi_seed_uuid('perm:src.supplier.bank.manage'), 'src.supplier.bank.manage', 'Enter or change supplier bank details', true),
  (public.enzi_seed_uuid('perm:src.supplier.bank.view'), 'src.supplier.bank.view', 'Reveal full supplier bank details', true),
  (public.enzi_seed_uuid('perm:src.supplier.bank.verify'), 'src.supplier.bank.verify', 'Verify supplier bank details (second person)', true),
  (public.enzi_seed_uuid('perm:src.po.view'), 'src.po.view', 'View purchase orders', false),
  (public.enzi_seed_uuid('perm:src.po.create'), 'src.po.create', 'Create and edit purchase orders', false),
  (public.enzi_seed_uuid('perm:src.po.submit'), 'src.po.submit', 'Submit, issue and amend purchase orders', false),
  (public.enzi_seed_uuid('perm:src.po.cancel'), 'src.po.cancel', 'Cancel purchase orders or their unshipped balance', false),
  (public.enzi_seed_uuid('perm:src.po.price.change'), 'src.po.price.change', 'Change PO unit prices (Founder only, DQ 2.8)', true),
  (public.enzi_seed_uuid('perm:src.po.legacy_capture'), 'src.po.legacy_capture', 'Capture in-flight POs at go-live (OD-46)', false),
  (public.enzi_seed_uuid('perm:src.report.view'), 'src.report.view', 'Sourcing reports', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant(code, ARRAY['src.supplier.view'])
FROM iam.role WHERE code IN ('FOUNDER','SOURCING_MANAGER','SOURCING_LEAD','PRODUCTION_COORDINATOR','QC_INSPECTOR','QC_MANAGER',
                             'LOGISTICS_COORDINATOR','AP_ACCOUNTANT','FINANCE_CONTROLLER','LEADERSHIP_VIEWER');
SELECT public.enzi_grant(code, ARRAY['src.po.view'])
FROM iam.role WHERE code IN ('FOUNDER','DESIGNER','MERCHANDISER','SOURCING_MANAGER','SOURCING_LEAD','PRODUCTION_COORDINATOR',
                             'QC_INSPECTOR','QC_MANAGER','LOGISTICS_COORDINATOR','WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR',
                             'HO_INVENTORY_CONTROLLER','AP_ACCOUNTANT','FINANCE_CONTROLLER','LEADERSHIP_VIEWER');
SELECT public.enzi_grant(code, ARRAY['src.report.view'])
FROM iam.role WHERE code IN ('FOUNDER','SOURCING_MANAGER','SOURCING_LEAD','FINANCE_CONTROLLER','LEADERSHIP_VIEWER');
SELECT public.enzi_grant('SOURCING_MANAGER', ARRAY['src.supplier.manage','src.supplier.bank.manage','src.po.create',
  'src.po.submit','src.po.cancel','src.po.legacy_capture']);
SELECT public.enzi_grant('FOUNDER', ARRAY['src.po.price.change','src.supplier.bank.view','src.supplier.bank.verify']);
SELECT public.enzi_grant('FINANCE_CONTROLLER', ARRAY['src.supplier.bank.view','src.supplier.bank.verify']);
SELECT public.enzi_grant('AP_ACCOUNTANT', ARRAY['src.supplier.bank.view']);
