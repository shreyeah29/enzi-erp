-- 0011 PRD Production Tracking (spec §4.6, §5.9, §6.3 W2/W3, §8.2, §8.4, §11).
-- Production tracking per purchase order, milestone templates and planned milestones, progress updates from factory
-- reports (Back Office and ENZI Field), delays with contract penalties and late_po exceptions (AC-15), material
-- issues to factories and factory consumption.

-- ---------- milestone templates (OD-19) ----------
CREATE TABLE IF NOT EXISTS prd.milestone_template (
  id uuid PRIMARY KEY,
  code varchar(30) NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9][A-Z0-9_]*$'),
  po_type text NOT NULL CHECK (po_type IN ('finished_goods','material','service')),
  name varchar(100) NOT NULL,
  seq smallint NOT NULL CHECK (seq > 0),
  offset_days_before_ex_factory smallint NOT NULL DEFAULT 0 CHECK (offset_days_before_ex_factory >= 0),
  is_ex_factory boolean NOT NULL DEFAULT false,
  -- Completed automatically by another module's event (QA final inspection passed, §4.6 (d) consumes qa.inspection.completed).
  auto_complete_on text CHECK (auto_complete_on IN ('final_inspection_passed')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
-- One active ex-factory milestone per PO type: it closes the production phase.
CREATE UNIQUE INDEX IF NOT EXISTS milestone_template_ex_factory_uq
  ON prd.milestone_template (po_type) WHERE is_ex_factory AND status = 'active';

-- ---------- production order: PRD's tracking record per approved PO ----------
CREATE TABLE IF NOT EXISTS prd.production_order (
  id uuid PRIMARY KEY,
  po_id uuid NOT NULL UNIQUE REFERENCES src.purchase_order(id),
  po_no varchar(40) NOT NULL,
  po_type text NOT NULL,
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  supplier_code varchar(20) NOT NULL,   -- snapshot for the status board and reports
  supplier_name varchar(200) NOT NULL,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  currency char(3) NOT NULL,
  ex_factory_date date,
  grace_days smallint NOT NULL DEFAULT 0,
  forecast_ex_factory_date date,
  actual_ex_factory_date date,
  last_update_on date,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','in_production','ex_factory','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS production_order_supplier_idx ON prd.production_order (supplier_id);

CREATE TABLE IF NOT EXISTS prd.order_milestone (
  id uuid PRIMARY KEY,
  po_id uuid NOT NULL REFERENCES src.purchase_order(id),
  milestone_template_id uuid NOT NULL REFERENCES prd.milestone_template(id),
  seq smallint NOT NULL,
  planned_date date,
  forecast_date date,
  actual_date date,
  qty_completed integer NOT NULL DEFAULT 0 CHECK (qty_completed >= 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','done','late')),
  flagged_late_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (po_id, milestone_template_id),
  CHECK (status <> 'done' OR actual_date IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS order_milestone_open_idx ON prd.order_milestone (planned_date) WHERE status IN ('pending','in_progress');

CREATE TABLE IF NOT EXISTS prd.progress_update (
  id uuid PRIMARY KEY,
  po_id uuid NOT NULL REFERENCES src.purchase_order(id),
  milestone_template_id uuid NOT NULL REFERENCES prd.milestone_template(id),
  report_date date NOT NULL,
  qty_completed integer NOT NULL DEFAULT 0 CHECK (qty_completed >= 0),
  milestone_done boolean NOT NULL DEFAULT false,
  actual_date date,
  forecast_ex_factory_date date,
  remarks text,
  entered_by uuid REFERENCES iam."user"(id),
  source text NOT NULL DEFAULT 'back_office' CHECK (source IN ('back_office','field')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS progress_update_po_idx ON prd.progress_update (po_id, report_date);

-- ---------- delays and penalties (DQ 4.7) ----------
CREATE TABLE IF NOT EXISTS prd.delay (
  id uuid PRIMARY KEY,
  po_id uuid NOT NULL REFERENCES src.purchase_order(id),
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  detected_on date NOT NULL,
  late_after date NOT NULL,
  forecast_ex_factory_date date,
  actual_ex_factory_date date,
  days_late integer NOT NULL CHECK (days_late > 0),
  reason_code_id uuid REFERENCES org.reason_code(id),
  reason_note text,
  contract_id uuid REFERENCES src.supplier_contract(id),
  penalty_basis text,
  penalty_rate_pct numeric(7,4),
  penalty_cap_pct numeric(7,4),
  penalty_units integer,
  penalty_basis_amount numeric(18,4),
  penalty_amount numeric(18,4),
  penalty_currency char(3),
  penalty_status text NOT NULL DEFAULT 'calculated'
    CHECK (penalty_status IN ('not_applicable','calculated','confirmed','waived','posted')),
  penalty_warning text,
  penalty_decided_by uuid REFERENCES iam."user"(id),
  penalty_decided_at timestamptz,
  penalty_decision_note text,
  exception_id uuid REFERENCES ctl.exception(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (status <> 'closed' OR reason_code_id IS NOT NULL),
  CHECK (penalty_status <> 'waived' OR penalty_decision_note IS NOT NULL)
);
-- At most one open delay per PO; later updates revise it.
CREATE UNIQUE INDEX IF NOT EXISTS delay_open_uq ON prd.delay (po_id) WHERE status = 'open';

-- ---------- material supply to factories (DQ 1.4, 4.1, 4.3) ----------
-- Issuing posts INV `issue_to_factory` (- from location, + supplier-site location, same owner); consumption posts
-- `consumption_at_factory` from the supplier site. Leftover fabric stays visible as supplier-site stock (OD-33).
CREATE TABLE IF NOT EXISTS prd.material_issue (
  id uuid PRIMARY KEY,
  po_id uuid NOT NULL REFERENCES src.purchase_order(id),
  issue_no varchar(40) UNIQUE,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),        -- PO buyer (scope and numbering)
  owner_legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),  -- owner of the material (stays the owner)
  from_location_id uuid NOT NULL REFERENCES org.location(id),
  to_location_id uuid NOT NULL REFERENCES org.location(id),
  issue_date date NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','issued','cancelled')),
  issued_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (status <> 'issued' OR issue_no IS NOT NULL),
  CHECK (from_location_id <> to_location_id)
);
CREATE INDEX IF NOT EXISTS material_issue_po_idx ON prd.material_issue (po_id);

CREATE TABLE IF NOT EXISTS prd.material_issue_line (
  id uuid PRIMARY KEY,
  issue_id uuid NOT NULL REFERENCES prd.material_issue(id),
  line_no smallint NOT NULL,
  material_id uuid NOT NULL REFERENCES pim.material(id),
  qty numeric(14,3) NOT NULL CHECK (qty > 0),
  uom varchar(10) NOT NULL,
  base_uom varchar(10) NOT NULL,
  qty_base numeric(14,3) NOT NULL CHECK (qty_base > 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (issue_id, line_no)
);

CREATE TABLE IF NOT EXISTS prd.material_consumption (
  id uuid PRIMARY KEY,
  po_id uuid NOT NULL REFERENCES src.purchase_order(id),
  material_id uuid NOT NULL REFERENCES pim.material(id),
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),        -- PO buyer (scope)
  location_id uuid NOT NULL REFERENCES org.location(id),
  owner_legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  qty_consumed numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_consumed >= 0),
  qty_wasted numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_wasted >= 0),
  uom varchar(10) NOT NULL,
  base_uom varchar(10) NOT NULL,
  qty_base numeric(14,3) NOT NULL CHECK (qty_base > 0),   -- consumed + wasted in the base unit
  reported_on date NOT NULL,
  remarks text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (qty_consumed + qty_wasted > 0)
);
CREATE INDEX IF NOT EXISTS material_consumption_po_idx ON prd.material_consumption (po_id, material_id);

-- ---------- seed: OD-19 default stages for finished-goods POs [ASM OD-19 offsets] ----------
INSERT INTO prd.milestone_template (id, code, po_type, name, seq, offset_days_before_ex_factory, is_ex_factory, auto_complete_on) VALUES
  (public.enzi_seed_uuid('prd_ms:FG_FABRIC_IN'), 'FG_FABRIC_IN', 'finished_goods', 'Fabric in-house', 1, 45, false, NULL),
  (public.enzi_seed_uuid('prd_ms:FG_CUTTING'), 'FG_CUTTING', 'finished_goods', 'Cutting', 2, 35, false, NULL),
  (public.enzi_seed_uuid('prd_ms:FG_SEWING'), 'FG_SEWING', 'finished_goods', 'Sewing', 3, 21, false, NULL),
  (public.enzi_seed_uuid('prd_ms:FG_FINISHING'), 'FG_FINISHING', 'finished_goods', 'Finishing', 4, 10, false, NULL),
  (public.enzi_seed_uuid('prd_ms:FG_PACKING'), 'FG_PACKING', 'finished_goods', 'Packing', 5, 5, false, NULL),
  (public.enzi_seed_uuid('prd_ms:FG_FINAL_INSPECTION'), 'FG_FINAL_INSPECTION', 'finished_goods', 'Final inspection', 6, 2, false, 'final_inspection_passed'),
  (public.enzi_seed_uuid('prd_ms:FG_EX_FACTORY'), 'FG_EX_FACTORY', 'finished_goods', 'Ex-factory', 7, 0, true, NULL)
ON CONFLICT (code) DO NOTHING;

-- ---------- message templates ----------
INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status) VALUES
  (public.enzi_seed_uuid('tpl:PRD_ORDER_DELAYED:email'), 'PRD_ORDER_DELAYED', 'email', 'PO {{poNo}} is late by {{days}} days',
   'Purchase order {{poNo}} from {{supplier}} is forecast ex-factory on {{forecast}}, {{days}} days after ex-factory {{exFactory}} plus grace. Penalty: {{penalty}}.',
   '["poNo","supplier","forecast","exFactory","days","penalty"]', 'transactional', 'approved'),
  (public.enzi_seed_uuid('tpl:PRD_MILESTONES_OVERDUE:email'), 'PRD_MILESTONES_OVERDUE', 'email', 'PO {{poNo}}: {{count}} milestone(s) overdue',
   'Purchase order {{poNo}} has overdue production milestones: {{milestones}}. Please enter a progress update from the latest factory report.',
   '["poNo","count","milestones"]', 'transactional', 'approved')
ON CONFLICT (code, channel, locale) DO NOTHING;

-- ---------- permissions and grants (§4.6 (f), §11.3 "Production progress, delays") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:prd.view'), 'prd.view', 'View production progress, delays, material issues', false),
  (public.enzi_seed_uuid('perm:prd.progress.update'), 'prd.progress.update', 'Enter production progress from factory reports', false),
  (public.enzi_seed_uuid('perm:prd.delay.manage'), 'prd.delay.manage', 'Record delay reasons and close delays', false),
  (public.enzi_seed_uuid('perm:prd.penalty.confirm'), 'prd.penalty.confirm', 'Confirm or waive delay penalties', false),
  (public.enzi_seed_uuid('perm:prd.material.manage'), 'prd.material.manage', 'Issue materials to factories and record consumption', false),
  (public.enzi_seed_uuid('perm:prd.template.manage'), 'prd.template.manage', 'Maintain production milestone templates', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant(code, ARRAY['prd.view'])
FROM iam.role WHERE code IN ('FOUNDER','MERCHANDISER','SOURCING_MANAGER','SOURCING_LEAD','PRODUCTION_COORDINATOR',
                             'QC_INSPECTOR','QC_MANAGER','LOGISTICS_COORDINATOR','AP_ACCOUNTANT','FINANCE_CONTROLLER',
                             'LEADERSHIP_VIEWER');
SELECT public.enzi_grant('PRODUCTION_COORDINATOR', ARRAY['prd.progress.update','prd.delay.manage','prd.material.manage']);
SELECT public.enzi_grant('SOURCING_MANAGER', ARRAY['prd.progress.update','prd.delay.manage','prd.penalty.confirm',
  'prd.material.manage','prd.template.manage']);
SELECT public.enzi_grant('SOURCING_LEAD', ARRAY['prd.delay.manage','prd.template.manage']);
