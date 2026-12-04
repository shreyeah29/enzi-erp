-- 0010 FIN ledger (spec §4.16, §5.19.2, §6.5 W5, §6.16, §8.2/§8.4 FIN rows, §11.4).
-- Chart of accounts per legal entity from a seedable template, posting rules (event type -> debit/credit accounts),
-- balanced immutable journals, AP (supplier invoices with 3-way-match references, debit notes, payment runs with a
-- bank list and realised FX), month-end FX revaluation, intercompany SG -> IN invoices, landed-cost postings,
-- write-offs and the period-close checklist.

-- ---------- settings ----------
CREATE TABLE IF NOT EXISTS fin.setting (
  id uuid PRIMARY KEY,
  legal_entity_id uuid REFERENCES org.legal_entity(id),   -- NULL = default for every entity
  key varchar(60) NOT NULL,
  value text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS fin_setting_uq ON fin.setting (
  coalesce(legal_entity_id, '00000000-0000-0000-0000-000000000000'::uuid), key);

INSERT INTO fin.setting (id, legal_entity_id, key, value) VALUES
  -- [ASM] Founder approves payment runs above this total (entity functional currency). §6.5 "Founder above threshold".
  (public.enzi_seed_uuid('fin-setting:payment_run.founder_threshold'), NULL, 'payment_run.founder_threshold', '50000'),
  -- [ASM OD-07] cost plus markup; the markup % is configuration for the tax advisers.
  (public.enzi_seed_uuid('fin-setting:ic.markup_pct'), NULL, 'ic.markup_pct', '10'),
  -- [ASM] used when the supplier has no payment term and the invoice gives no due date.
  (public.enzi_seed_uuid('fin-setting:ap.default_term_days'), NULL, 'ap.default_term_days', '30'),
  -- [ASM] 3-way-match tolerances (percent) before an invoice goes to 'variance' and on hold.
  (public.enzi_seed_uuid('fin-setting:ap.match_qty_tolerance_pct'), NULL, 'ap.match_qty_tolerance_pct', '0'),
  (public.enzi_seed_uuid('fin-setting:ap.match_price_tolerance_pct'), NULL, 'ap.match_price_tolerance_pct', '0'),
  -- Rounding differences up to this functional amount go to the rounding account; larger ones are rejected.
  (public.enzi_seed_uuid('fin-setting:gl.rounding_tolerance'), NULL, 'gl.rounding_tolerance', '0.05')
ON CONFLICT DO NOTHING;

-- ---------- chart of accounts template ----------
CREATE TABLE IF NOT EXISTS fin.coa_template_account (
  id uuid PRIMARY KEY,
  template_code varchar(20) NOT NULL,
  code varchar(20) NOT NULL,
  name varchar(120) NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('asset','liability','equity','income','expense')),
  is_control boolean NOT NULL DEFAULT false,
  system_role varchar(40),
  UNIQUE (template_code, code)
);

CREATE TABLE IF NOT EXISTS fin.coa_template_rule (
  id uuid PRIMARY KEY,
  template_code varchar(20) NOT NULL,
  event_type varchar(80) NOT NULL,
  line_role varchar(40) NOT NULL,
  side text NOT NULL CHECK (side IN ('debit','credit')),
  account_code varchar(20) NOT NULL,
  UNIQUE (template_code, event_type, line_role)
);

INSERT INTO fin.coa_template_account (id, template_code, code, name, account_type, is_control, system_role)
SELECT public.enzi_seed_uuid('coa:STANDARD:' || a.code), 'STANDARD', a.code, a.name, a.t, a.ctl, a.role
FROM (VALUES
  ('1100', 'Bank', 'asset', false, 'bank'),
  ('1200', 'Trade receivables', 'asset', true, 'ar'),
  ('1250', 'Intercompany receivable', 'asset', true, 'ic_receivable'),
  ('1300', 'Inventory', 'asset', true, 'inventory'),
  ('1400', 'Input tax recoverable', 'asset', false, 'input_tax'),
  ('2100', 'Trade payables', 'liability', true, 'ap'),
  ('2150', 'Intercompany payable', 'liability', true, 'ic_payable'),
  ('2200', 'Employee reimbursements payable', 'liability', true, 'employee_payable'),
  ('2300', 'Freight and clearing accruals', 'liability', false, 'landed_cost_accrual'),
  ('2310', 'Customs duty payable', 'liability', false, 'duty_payable'),
  ('3000', 'Share capital', 'equity', false, NULL),
  ('3100', 'Retained earnings', 'equity', false, 'retained_earnings'),
  ('4000', 'Sales revenue', 'income', false, 'revenue'),
  ('4100', 'Intercompany revenue', 'income', false, 'ic_revenue'),
  ('4900', 'Other income', 'income', false, 'other_income'),
  ('5000', 'Cost of goods sold', 'expense', false, 'cogs'),
  ('5100', 'Purchases', 'expense', false, 'purchases'),
  ('5200', 'Freight and logistics', 'expense', false, 'freight_expense'),
  ('6100', 'Travel and employee expenses', 'expense', false, 'employee_expense'),
  ('6200', 'Write-offs', 'expense', false, 'write_off_expense'),
  ('7100', 'Realised FX gain/loss', 'expense', false, 'fx_realised'),
  ('7200', 'Unrealised FX gain/loss', 'expense', false, 'fx_unrealised'),
  ('7900', 'Rounding differences', 'expense', false, 'rounding')
) AS a(code, name, t, ctl, role)
ON CONFLICT (template_code, code) DO NOTHING;

INSERT INTO fin.coa_template_rule (id, template_code, event_type, line_role, side, account_code)
SELECT public.enzi_seed_uuid('coa-rule:STANDARD:' || r.ev || ':' || r.role), 'STANDARD', r.ev, r.role, r.side, r.code
FROM (VALUES
  ('hr.expense_claim.approved', 'employee_expense', 'debit', '6100'),
  ('hr.expense_claim.approved', 'employee_payable', 'credit', '2200'),
  ('fin.supplier_invoice.approved', 'purchases', 'debit', '5100'),
  ('fin.supplier_invoice.approved', 'freight_expense', 'debit', '5200'),
  ('fin.supplier_invoice.approved', 'input_tax', 'debit', '1400'),
  ('fin.supplier_invoice.approved', 'ap', 'credit', '2100'),
  ('fin.debit_note.approved', 'ap', 'debit', '2100'),
  ('fin.debit_note.approved', 'purchases', 'credit', '5100'),
  ('fin.debit_note.approved', 'other_income', 'credit', '4900'),
  ('fin.supplier_payment.confirmed', 'ap', 'debit', '2100'),
  ('fin.supplier_payment.confirmed', 'bank', 'credit', '1100'),
  ('fin.supplier_payment.confirmed', 'fx_realised', 'debit', '7100'),
  ('fin.fx_revaluation', 'ap', 'credit', '2100'),
  ('fin.fx_revaluation', 'ic_payable', 'credit', '2150'),
  ('fin.fx_revaluation', 'ic_receivable', 'debit', '1250'),
  ('fin.fx_revaluation', 'fx_unrealised', 'debit', '7200'),
  ('fin.ic_invoice.seller', 'ic_receivable', 'debit', '1250'),
  ('fin.ic_invoice.seller', 'ic_revenue', 'credit', '4100'),
  ('fin.ic_invoice.buyer', 'inventory', 'debit', '1300'),
  ('fin.ic_invoice.buyer', 'ic_payable', 'credit', '2150'),
  ('fin.landed_cost', 'inventory', 'debit', '1300'),
  ('fin.landed_cost', 'landed_cost_accrual', 'credit', '2300'),
  ('fin.landed_cost', 'duty_payable', 'credit', '2310'),
  ('fin.write_off', 'ap', 'debit', '2100'),
  ('fin.write_off', 'other_income', 'credit', '4900'),
  ('fin.write_off', 'write_off_expense', 'debit', '6200')
) AS r(ev, role, side, code)
ON CONFLICT (template_code, event_type, line_role) DO NOTHING;

-- ---------- chart of accounts ----------
CREATE TABLE IF NOT EXISTS fin.account (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  code varchar(20) NOT NULL,
  name varchar(120) NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('asset','liability','equity','income','expense')),
  is_control boolean NOT NULL DEFAULT false,     -- AP, inventory etc. are not posted manually
  currency char(3) REFERENCES org.currency(code), -- NULL = any
  system_role varchar(40),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (legal_entity_id, code)
);
CREATE UNIQUE INDEX IF NOT EXISTS account_role_uq ON fin.account (legal_entity_id, system_role) WHERE system_role IS NOT NULL;

-- ---------- posting rules ----------
CREATE TABLE IF NOT EXISTS fin.posting_rule (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  event_type varchar(80) NOT NULL,
  line_role varchar(40) NOT NULL,
  side text NOT NULL CHECK (side IN ('debit','credit')),
  account_id uuid NOT NULL REFERENCES fin.account(id),
  dimension_mapping jsonb NOT NULL DEFAULT '{}',
  valid_from date NOT NULL,
  valid_to date,
  status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval','approved','rejected')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX IF NOT EXISTS posting_rule_lookup ON fin.posting_rule (legal_entity_id, event_type, status);
ALTER TABLE fin.posting_rule DROP CONSTRAINT IF EXISTS posting_rule_no_overlap;
ALTER TABLE fin.posting_rule ADD CONSTRAINT posting_rule_no_overlap
  EXCLUDE USING gist (legal_entity_id WITH =, event_type WITH =, line_role WITH =,
                      daterange(valid_from, coalesce(valid_to, 'infinity'::date), '[]') WITH &&)
  WHERE (status = 'approved');

-- ---------- journals ----------
CREATE TABLE IF NOT EXISTS fin.journal_entry (
  id uuid PRIMARY KEY,
  journal_no varchar(30) NOT NULL,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  journal_date date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('auto','manual','reversal','revaluation')),
  event_type varchar(80),
  source_type varchar(60),
  source_id uuid,
  source_event_id uuid,
  posting_key varchar(120),                    -- idempotent posting: one journal per key and entity
  currency char(3) NOT NULL REFERENCES org.currency(code),  -- functional currency of the entity
  status text NOT NULL CHECK (status IN ('pending_approval','posted','reversed','rejected')),
  reversal_of_id uuid REFERENCES fin.journal_entry(id),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  narration text,
  posted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (legal_entity_id, journal_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS journal_posting_key_uq ON fin.journal_entry (legal_entity_id, posting_key) WHERE posting_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS journal_source_event_uq ON fin.journal_entry (source_event_id, legal_entity_id) WHERE source_event_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS journal_one_reversal ON fin.journal_entry (reversal_of_id) WHERE reversal_of_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS journal_entity_date ON fin.journal_entry (legal_entity_id, journal_date);
CREATE INDEX IF NOT EXISTS journal_source ON fin.journal_entry (source_type, source_id);

CREATE TABLE IF NOT EXISTS fin.journal_line (
  id uuid PRIMARY KEY,
  journal_id uuid NOT NULL REFERENCES fin.journal_entry(id),
  line_no smallint NOT NULL,
  account_id uuid NOT NULL REFERENCES fin.account(id),
  line_role varchar(40),
  debit numeric(18,4) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(18,4) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  txn_currency char(3) NOT NULL REFERENCES org.currency(code),
  txn_amount numeric(18,4) NOT NULL,
  fx_rate numeric(18,8) NOT NULL CHECK (fx_rate > 0),
  location_id uuid REFERENCES org.location(id),
  channel varchar(20),
  season_id uuid,
  supplier_id uuid,
  customer_id uuid,
  cost_centre varchar(30),
  memo varchar(300),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)),
  UNIQUE (journal_id, line_no)
);
CREATE INDEX IF NOT EXISTS journal_line_account ON fin.journal_line (account_id);

-- Σ debit = Σ credit per journal, checked at commit (deferred constraint trigger, §5.19.2).
CREATE OR REPLACE FUNCTION fin.check_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d numeric; c numeric;
BEGIN
  SELECT coalesce(sum(debit), 0), coalesce(sum(credit), 0) INTO d, c FROM fin.journal_line WHERE journal_id = NEW.journal_id;
  IF d <> c THEN
    RAISE EXCEPTION 'Journal % is not balanced (debit %, credit %)', NEW.journal_id, d, c USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS journal_line_balanced ON fin.journal_line;
CREATE CONSTRAINT TRIGGER journal_line_balanced AFTER INSERT ON fin.journal_line
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fin.check_journal_balanced();

-- Posted journals are immutable; corrections are reversals (§4.16(c)).
CREATE OR REPLACE FUNCTION fin.journal_line_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Journal lines are immutable; post a reversal instead' USING ERRCODE = 'check_violation';
END $$;
DROP TRIGGER IF EXISTS journal_line_no_change ON fin.journal_line;
CREATE TRIGGER journal_line_no_change BEFORE UPDATE OR DELETE ON fin.journal_line
  FOR EACH ROW EXECUTE FUNCTION fin.journal_line_immutable();

CREATE OR REPLACE FUNCTION fin.journal_entry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Journals cannot be deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('posted','reversed','rejected') AND (
       NEW.journal_no <> OLD.journal_no OR NEW.legal_entity_id <> OLD.legal_entity_id OR NEW.journal_date <> OLD.journal_date
       OR NEW.currency <> OLD.currency OR NEW.kind <> OLD.kind
       OR NOT (NEW.status = OLD.status OR (OLD.status = 'posted' AND NEW.status = 'reversed'))) THEN
    RAISE EXCEPTION 'Posted journal % is immutable', OLD.journal_no USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS journal_entry_guard ON fin.journal_entry;
CREATE TRIGGER journal_entry_guard BEFORE UPDATE OR DELETE ON fin.journal_entry
  FOR EACH ROW EXECUTE FUNCTION fin.journal_entry_guard();

-- Events that could not post (no rules for the entity yet, closed period ...). Retried by a job; blocks period close.
CREATE TABLE IF NOT EXISTS fin.unposted_event (
  id uuid PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE,
  event_type varchar(80) NOT NULL,
  legal_entity_id uuid REFERENCES org.legal_entity(id),
  event_date date,
  payload jsonb NOT NULL,
  error_code varchar(60) NOT NULL,
  error_message text NOT NULL,
  attempts integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','posted','ignored')),
  journal_id uuid REFERENCES fin.journal_entry(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS unposted_event_pending ON fin.unposted_event (legal_entity_id) WHERE status = 'pending';

-- ---------- bank accounts ----------
CREATE TABLE IF NOT EXISTS fin.bank_account (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  code varchar(20) NOT NULL,
  bank_name varchar(120) NOT NULL,
  account_no_masked varchar(30) NOT NULL,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  gl_account_id uuid NOT NULL REFERENCES fin.account(id),
  payment_file_format varchar(30) NOT NULL DEFAULT 'generic_csv',  -- DQ 1.10 open
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (legal_entity_id, code)
);

-- ---------- supplier invoices ----------
CREATE TABLE IF NOT EXISTS fin.supplier_invoice (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  supplier_invoice_no varchar(50) NOT NULL,
  invoice_type text NOT NULL CHECK (invoice_type IN ('fg','material','freight','customs_broker','carrier','other')),
  invoice_date date NOT NULL,
  due_date date NOT NULL,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  amount_net numeric(18,4) NOT NULL CHECK (amount_net >= 0),
  amount_tax numeric(18,4) NOT NULL DEFAULT 0 CHECK (amount_tax >= 0),
  amount_total numeric(18,4) NOT NULL CHECK (amount_total > 0),
  amount_paid numeric(18,4) NOT NULL DEFAULT 0,
  amount_credited numeric(18,4) NOT NULL DEFAULT 0,
  amount_written_off numeric(18,4) NOT NULL DEFAULT 0,
  fx_rate numeric(18,8),                     -- invoice-date rate to functional, fixed at approval
  amount_functional numeric(18,4),
  match_status text NOT NULL DEFAULT 'unmatched' CHECK (match_status IN ('unmatched','matched','variance')),
  hold boolean NOT NULL DEFAULT false,
  hold_reason varchar(200),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','partially_paid','paid','cancelled')),
  journal_id uuid REFERENCES fin.journal_entry(id),
  approved_by uuid,
  approved_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (supplier_id, supplier_invoice_no),
  CHECK (amount_paid + amount_credited + amount_written_off <= amount_total)
);
CREATE INDEX IF NOT EXISTS supplier_invoice_open ON fin.supplier_invoice (legal_entity_id, due_date) WHERE status IN ('approved','partially_paid');

-- 3-way match references: PO line and receipt are plain uuids (SRC / WMS own them; no FK so FIN does not depend on WMS).
CREATE TABLE IF NOT EXISTS fin.supplier_invoice_line (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES fin.supplier_invoice(id),
  line_no smallint NOT NULL,
  po_line_id uuid,
  receipt_id uuid,
  receipt_line_id uuid,
  shipment_line_id uuid,
  cost_charge_id uuid,
  description varchar(300) NOT NULL,
  qty numeric(18,4) NOT NULL CHECK (qty > 0),
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0),
  amount numeric(18,4) NOT NULL,
  expected_unit_price numeric(18,4),    -- PO price, as given by the matcher
  received_qty numeric(18,4),           -- receipt quantity, as given by the matcher
  match_status text NOT NULL DEFAULT 'unmatched' CHECK (match_status IN ('unmatched','matched','variance')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (invoice_id, line_no)
);

-- ---------- debit notes ----------
CREATE TABLE IF NOT EXISTS fin.debit_note (
  id uuid PRIMARY KEY,
  debit_note_no varchar(30) NOT NULL,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  supplier_invoice_id uuid REFERENCES fin.supplier_invoice(id),
  reason text NOT NULL CHECK (reason IN ('penalty','shortage','return_to_supplier','price')),
  source_type varchar(60),
  source_id uuid,
  note_date date NOT NULL,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  amount numeric(18,4) NOT NULL CHECK (amount > 0),
  fx_rate numeric(18,8),
  amount_written_off numeric(18,4) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','cancelled')),
  journal_id uuid REFERENCES fin.journal_entry(id),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (legal_entity_id, debit_note_no)
);

-- ---------- payment runs ----------
CREATE TABLE IF NOT EXISTS fin.payment_run (
  id uuid PRIMARY KEY,
  run_no varchar(30) NOT NULL,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  bank_account_id uuid NOT NULL REFERENCES fin.bank_account(id),
  run_date date NOT NULL,
  due_by date NOT NULL,
  total_functional numeric(18,4) NOT NULL DEFAULT 0,
  approval_request_id uuid REFERENCES wf.approval_request(id),
  export_file_id uuid REFERENCES doc.file_object(id),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','pending_approval','approved','exported','confirmed','cancelled')),
  prepared_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (legal_entity_id, run_no)
);

CREATE TABLE IF NOT EXISTS fin.payment_run_line (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES fin.payment_run(id),
  supplier_invoice_id uuid NOT NULL REFERENCES fin.supplier_invoice(id),
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  currency char(3) NOT NULL REFERENCES org.currency(code),
  amount_txn numeric(18,4) NOT NULL CHECK (amount_txn > 0),
  supplier_bank_account_id uuid,            -- snapshot at approval (§6.5 failure path)
  bank_snapshot jsonb,
  status text NOT NULL DEFAULT 'included' CHECK (status IN ('included','held','paid','rejected')),
  hold_reason varchar(200),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (run_id, supplier_invoice_id)
);

CREATE TABLE IF NOT EXISTS fin.supplier_payment (
  id uuid PRIMARY KEY,
  run_line_id uuid NOT NULL UNIQUE REFERENCES fin.payment_run_line(id),
  paid_on date NOT NULL,
  bank_reference varchar(60) NOT NULL,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  amount_txn numeric(18,4) NOT NULL,
  fx_rate_on_payment_date numeric(18,8) NOT NULL,
  amount_functional numeric(18,4) NOT NULL,
  carrying_functional numeric(18,4) NOT NULL,
  realised_fx_gain_loss numeric(18,4) NOT NULL,   -- positive = loss (more functional currency paid)
  journal_id uuid REFERENCES fin.journal_entry(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

-- ---------- intercompany ----------
CREATE TABLE IF NOT EXISTS fin.intercompany_invoice (
  id uuid PRIMARY KEY,
  ic_invoice_no varchar(30) NOT NULL,
  seller_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  buyer_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  shipment_id uuid NOT NULL UNIQUE,              -- LGX shipment (plain uuid: LGX is built separately)
  invoice_date date NOT NULL,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  transfer_price_method text NOT NULL DEFAULT 'cost_plus' CHECK (transfer_price_method IN ('cost_plus')),
  markup_pct numeric(7,4) NOT NULL,
  total numeric(18,4) NOT NULL CHECK (total > 0),
  seller_fx_rate numeric(18,8) NOT NULL,
  buyer_fx_rate numeric(18,8) NOT NULL,
  amount_settled numeric(18,4) NOT NULL DEFAULT 0,
  seller_journal_id uuid REFERENCES fin.journal_entry(id),
  buyer_journal_id uuid REFERENCES fin.journal_entry(id),
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','settled')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (seller_entity_id, ic_invoice_no),
  CHECK (seller_entity_id <> buyer_entity_id)
);

CREATE TABLE IF NOT EXISTS fin.intercompany_invoice_line (
  id uuid PRIMARY KEY,
  ic_invoice_id uuid NOT NULL REFERENCES fin.intercompany_invoice(id),
  line_no smallint NOT NULL,
  sku_id uuid NOT NULL,
  qty numeric(18,4) NOT NULL CHECK (qty > 0),
  unit_cost numeric(18,4) NOT NULL CHECK (unit_cost >= 0),
  unit_price numeric(18,4) NOT NULL,
  amount numeric(18,4) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (ic_invoice_id, line_no)
);

-- ---------- landed cost postings (called by LGX) ----------
CREATE TABLE IF NOT EXISTS fin.landed_cost_posting (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  shipment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('accrual','final')),
  posting_date date NOT NULL,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  freight_amount numeric(18,4) NOT NULL DEFAULT 0,
  duty_amount numeric(18,4) NOT NULL DEFAULT 0,
  other_amount numeric(18,4) NOT NULL DEFAULT 0,
  journal_id uuid NOT NULL REFERENCES fin.journal_entry(id),
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','superseded')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (shipment_id, kind)
);

-- ---------- FX revaluation ----------
CREATE TABLE IF NOT EXISTS fin.fx_revaluation (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  period_end date NOT NULL,
  item_count integer NOT NULL,
  net_amount numeric(18,4) NOT NULL,
  journal_id uuid REFERENCES fin.journal_entry(id),
  reversal_journal_id uuid REFERENCES fin.journal_entry(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (legal_entity_id, period_end)
);

-- ---------- write-offs ----------
CREATE TABLE IF NOT EXISTS fin.write_off (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  subject_type text NOT NULL CHECK (subject_type IN ('supplier_invoice','debit_note')),
  subject_id uuid NOT NULL,
  write_off_date date NOT NULL,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  amount numeric(18,4) NOT NULL CHECK (amount > 0),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval','posted','rejected')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  journal_id uuid REFERENCES fin.journal_entry(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

-- ---------- read views over SRC ----------
-- Cross-module reads go through rpt views (CODING_STANDARDS "owning module's API or rpt views"). FIN cannot import
-- SRC's service because SRC -> PIM -> FIN already form a module chain. Bank details are masked only.
CREATE OR REPLACE VIEW rpt.fin_supplier AS
  SELECT s.id, s.supplier_code, s.legal_name, s.currency, s.status, s.payment_term_id,
         (SELECT max(l.days_after) FROM src.payment_term_line l WHERE l.term_id = s.payment_term_id) AS term_days
  FROM src.supplier s;

CREATE OR REPLACE VIEW rpt.fin_supplier_bank AS
  SELECT b.id, b.supplier_id, b.bank_name, b.account_name, '****' || b.account_no_last4 AS account_no_masked, b.swift_bic,
         CASE WHEN b.iban_last4 IS NULL THEN NULL ELSE '****' || b.iban_last4 END AS iban_masked,
         b.currency, b.status, b.verified_at
  FROM src.supplier_bank_account b WHERE b.status IN ('active','pending_verification');

-- ---------- approval policies ----------
INSERT INTO wf.approval_policy (id, code, doc_type, description, condition_json, priority, active) VALUES
  (public.enzi_seed_uuid('pol:PAYMENT_RUN_FOUNDER'), 'PAYMENT_RUN_FOUNDER', 'PAYMENT_RUN',
   'Supplier payment runs above the Founder threshold (FC, then Founder, §6.5)', '{}', 100, true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO wf.approval_policy_step (id, policy_id, step_no, approver_role_id, timeout_hours)
SELECT public.enzi_seed_uuid('step:' || p.code || ':' || s.step_no), p.id, s.step_no, r.id, s.timeout_hours
FROM (VALUES
  ('PAYMENT_RUN_FOUNDER', 1, 'FINANCE_CONTROLLER', 24),
  ('PAYMENT_RUN_FOUNDER', 2, 'FOUNDER', 24)
) AS s(policy, step_no, role, timeout_hours)
JOIN wf.approval_policy p ON p.code = s.policy
JOIN iam.role r ON r.code = s.role
ON CONFLICT (policy_id, step_no) DO NOTHING;

-- ---------- permissions (§11.3 rows "Journals, GL", "Supplier invoices, payment runs", "Tax config, posting rules",
-- "Fiscal periods", "Shipments, customs, landed cost") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:fin.gl.view'), 'fin.gl.view', 'View accounts, posting rules and journals', false),
  (public.enzi_seed_uuid('perm:fin.gl.setup'), 'fin.gl.setup', 'Set up the chart of accounts and bank accounts', true),
  (public.enzi_seed_uuid('perm:fin.gl.manual'), 'fin.gl.manual', 'Create manual journals (MANUAL_JOURNAL approval)', true),
  (public.enzi_seed_uuid('perm:fin.gl.reverse'), 'fin.gl.reverse', 'Reverse posted journals', true),
  (public.enzi_seed_uuid('perm:fin.gl.post_soft_closed'), 'fin.gl.post_soft_closed', 'Post into a soft-closed period', true),
  (public.enzi_seed_uuid('perm:fin.posting_rule.propose'), 'fin.posting_rule.propose', 'Propose posting-rule changes (TAX_CONFIG_CHANGE)', true),
  (public.enzi_seed_uuid('perm:fin.ap.view'), 'fin.ap.view', 'View supplier invoices, debit notes and payment runs', false),
  (public.enzi_seed_uuid('perm:fin.ap.create'), 'fin.ap.create', 'Enter supplier invoices and debit notes; prepare, export and confirm payment runs', false),
  (public.enzi_seed_uuid('perm:fin.ap.approve'), 'fin.ap.approve', 'Approve supplier invoices and debit notes', true),
  (public.enzi_seed_uuid('perm:fin.payment.approve'), 'fin.payment.approve', 'Approve payment runs', true),
  (public.enzi_seed_uuid('perm:fin.ic.view'), 'fin.ic.view', 'View intercompany invoices', false),
  (public.enzi_seed_uuid('perm:fin.ic.create'), 'fin.ic.create', 'Create intercompany invoices', true),
  (public.enzi_seed_uuid('perm:fin.landed_cost.post'), 'fin.landed_cost.post', 'Post landed cost and duty', true),
  (public.enzi_seed_uuid('perm:fin.fx.revalue'), 'fin.fx.revalue', 'Run the month-end FX revaluation', true),
  (public.enzi_seed_uuid('perm:fin.writeoff.request'), 'fin.writeoff.request', 'Request write-offs (WRITE_OFF approval)', true),
  (public.enzi_seed_uuid('perm:fin.period.close'), 'fin.period.close', 'Soft-close and close fiscal periods', true),
  (public.enzi_seed_uuid('perm:fin.unposted.manage'), 'fin.unposted.manage', 'Retry or ignore events that could not post', true),
  (public.enzi_seed_uuid('perm:fin.report.view'), 'fin.report.view', 'Trial balance, GL detail and AP ageing', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant('FINANCE_CONTROLLER', ARRAY['fin.gl.view','fin.gl.setup','fin.gl.manual','fin.gl.reverse',
  'fin.gl.post_soft_closed','fin.posting_rule.propose','fin.ap.view','fin.ap.create','fin.ap.approve','fin.payment.approve',
  'fin.ic.view','fin.ic.create','fin.landed_cost.post','fin.fx.revalue','fin.writeoff.request','fin.period.close',
  'fin.unposted.manage','fin.report.view','doc.file.upload']);
SELECT public.enzi_grant('AP_ACCOUNTANT', ARRAY['fin.gl.view','fin.gl.post_soft_closed','fin.ap.view','fin.ap.create',
  'fin.ic.view','fin.writeoff.request','fin.report.view','doc.file.upload']);
SELECT public.enzi_grant('FOUNDER', ARRAY['fin.gl.view','fin.ap.view','fin.payment.approve','fin.ic.view','fin.report.view']);
SELECT public.enzi_grant('EXTERNAL_REVIEWER', ARRAY['fin.gl.view','fin.ap.view','fin.ic.view','fin.report.view']);
SELECT public.enzi_grant('SOURCING_MANAGER', ARRAY['fin.ap.view']);
