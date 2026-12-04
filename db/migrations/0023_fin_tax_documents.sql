-- 0023 FIN tax documents, GST e-invoice / e-way bill queue, settlements, POS postings, accounting export, and the
-- messaging delivery additions (spec §4.16, §5.19, §6.7, §6.8, §6.13, §9.2 I4-I7 and I11, §13.4).

-- ---------- settings ----------
INSERT INTO fin.setting (id, legal_entity_id, key, value) VALUES
  -- [ASM OD-30] E-invoicing (IRN) applies to B2B and inter-GSTIN stock-transfer invoices; B2C retail is exempt.
  (public.enzi_seed_uuid('fin-setting:gst.einvoice_enabled'), NULL, 'gst.einvoice_enabled', 'true'),
  -- [ASM OD-30] An e-way bill is required for an inter-GSTIN movement at or above this consignment value (INR).
  (public.enzi_seed_uuid('fin-setting:gst.eway_threshold'), NULL, 'gst.eway_threshold', '50000'),
  -- [ASM] GST provider calls are retried this many times before the record is marked failed.
  (public.enzi_seed_uuid('fin-setting:gst.max_attempts'), NULL, 'gst.max_attempts', '5')
ON CONFLICT DO NOTHING;

-- ---------- tax documents (§5.19.3) ----------
CREATE TABLE IF NOT EXISTS tax.tax_document (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  tax_registration_id uuid NOT NULL REFERENCES org.tax_registration(id),
  location_id uuid REFERENCES org.location(id),
  doc_kind text NOT NULL CHECK (doc_kind IN ('tax_invoice','credit_note','delivery_challan','bill_of_supply')),
  doc_no varchar(16) NOT NULL,
  doc_date date NOT NULL,
  supply_type text NOT NULL CHECK (supply_type IN ('b2c','b2b','stock_transfer')),
  channel varchar(20),
  buyer_name varchar(200),                -- PII for B2C; kept under the invoice retention rule (OD-50)
  buyer_gstin varchar(20),
  seller_state char(2) NOT NULL,
  place_of_supply_state char(2) NOT NULL,
  source_type varchar(60) NOT NULL,       -- pos.sale / om.fulfilment / inv.transfer_order
  source_id uuid NOT NULL,
  source_group_id uuid,                   -- the online order of a fulfilment invoice
  source_event_id uuid,
  original_tax_document_id uuid REFERENCES tax.tax_document(id),
  currency char(3) NOT NULL REFERENCES org.currency(code),
  taxable_value numeric(18,4) NOT NULL DEFAULT 0,
  cgst numeric(18,4) NOT NULL DEFAULT 0,
  sgst numeric(18,4) NOT NULL DEFAULT 0,
  igst numeric(18,4) NOT NULL DEFAULT 0,
  rounding numeric(18,4) NOT NULL DEFAULT 0,
  total numeric(18,4) NOT NULL DEFAULT 0,
  einvoice_required boolean NOT NULL DEFAULT false,
  retention_class text NOT NULL DEFAULT 'invoice_8y' CHECK (retention_class = 'invoice_8y'),
  retain_until date NOT NULL,             -- 8 years from the end of the fiscal year (§13.4)
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','cancelled')),
  cancelled_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (tax_registration_id, doc_kind, doc_no),
  UNIQUE (source_type, source_id, doc_kind)
);
CREATE INDEX IF NOT EXISTS tax_document_entity_date ON tax.tax_document (legal_entity_id, doc_date);
CREATE INDEX IF NOT EXISTS tax_document_group ON tax.tax_document (source_group_id) WHERE source_group_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS tax.tax_document_line (
  id uuid PRIMARY KEY,
  tax_document_id uuid NOT NULL REFERENCES tax.tax_document(id),
  line_no smallint NOT NULL,
  source_line_id uuid,                    -- pos.sale_line / om.order_line / inv.transfer_order_line
  sku_id uuid REFERENCES pim.sku(id),
  description varchar(200),
  hsn_code varchar(8),
  qty numeric(18,4) NOT NULL,
  taxable_value numeric(18,4) NOT NULL,
  rate_pct numeric(7,4) NOT NULL,
  cgst numeric(18,4) NOT NULL DEFAULT 0,
  sgst numeric(18,4) NOT NULL DEFAULT 0,
  igst numeric(18,4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (tax_document_id, line_no)
);

-- Tax documents are kept for the retention period and never deleted; issued content is immutable (only the status,
-- cancellation fields and bookkeeping columns change).
CREATE OR REPLACE FUNCTION tax.tax_document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Tax documents cannot be deleted (retention %)', OLD.retain_until USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.doc_no <> OLD.doc_no OR NEW.doc_kind <> OLD.doc_kind OR NEW.doc_date <> OLD.doc_date
     OR NEW.tax_registration_id <> OLD.tax_registration_id OR NEW.taxable_value <> OLD.taxable_value
     OR NEW.cgst <> OLD.cgst OR NEW.sgst <> OLD.sgst OR NEW.igst <> OLD.igst OR NEW.total <> OLD.total
     OR NEW.retain_until < OLD.retain_until OR (OLD.status = 'cancelled' AND NEW.status <> 'cancelled') THEN
    RAISE EXCEPTION 'Tax document % is immutable', OLD.doc_no USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS tax_document_guard ON tax.tax_document;
CREATE TRIGGER tax_document_guard BEFORE UPDATE OR DELETE ON tax.tax_document
  FOR EACH ROW EXECUTE FUNCTION tax.tax_document_guard();

CREATE OR REPLACE FUNCTION tax.tax_document_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Tax document lines are immutable' USING ERRCODE = 'check_violation';
END $$;
DROP TRIGGER IF EXISTS tax_document_line_guard ON tax.tax_document_line;
CREATE TRIGGER tax_document_line_guard BEFORE UPDATE OR DELETE ON tax.tax_document_line
  FOR EACH ROW EXECUTE FUNCTION tax.tax_document_line_guard();

-- ---------- GST provider records (I7): queued, retried by fin.gst_provider_queue ----------
CREATE TABLE IF NOT EXISTS tax.einvoice_record (
  id uuid PRIMARY KEY,
  tax_document_id uuid NOT NULL UNIQUE REFERENCES tax.tax_document(id),
  irn varchar(64),
  ack_no varchar(30),
  ack_date timestamptz,
  signed_qr text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','generated','cancelled','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS einvoice_pending ON tax.einvoice_record (next_attempt_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS tax.eway_bill (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  source_type varchar(60) NOT NULL,
  source_id uuid NOT NULL,
  tax_document_id uuid REFERENCES tax.tax_document(id),
  from_location_id uuid NOT NULL REFERENCES org.location(id),
  to_location_id uuid NOT NULL REFERENCES org.location(id),
  from_gstin varchar(20) NOT NULL,
  to_gstin varchar(20) NOT NULL,
  consignment_value numeric(18,4) NOT NULL CHECK (consignment_value > 0),
  transport_mode text NOT NULL DEFAULT 'road' CHECK (transport_mode IN ('road','rail','air','ship')),
  vehicle_no varchar(20),
  distance_km integer CHECK (distance_km IS NULL OR distance_km > 0),
  ewb_no varchar(20),
  generated_at timestamptz,
  valid_until timestamptz,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','generated','cancelled','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS eway_bill_one_live ON tax.eway_bill (source_type, source_id)
  WHERE status IN ('pending','generated');
CREATE INDEX IF NOT EXISTS eway_bill_pending ON tax.eway_bill (next_attempt_at) WHERE status = 'pending';

-- ---------- settlements (§5.19.2) ----------
CREATE TABLE IF NOT EXISTS fin.settlement_batch (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  provider varchar(40) NOT NULL,                     -- gateway / acquirer name (OD-22, OD-23)
  provider_kind text NOT NULL CHECK (provider_kind IN ('gateway','card','upi')),
  batch_ref varchar(60) NOT NULL,
  settlement_date date NOT NULL,
  currency char(3) NOT NULL REFERENCES org.currency(code),
  bank_account_id uuid REFERENCES fin.bank_account(id),
  gross numeric(18,4) NOT NULL DEFAULT 0,
  fees numeric(18,4) NOT NULL DEFAULT 0,
  tax_on_fees numeric(18,4) NOT NULL DEFAULT 0,
  net numeric(18,4) NOT NULL DEFAULT 0,
  file_id uuid REFERENCES doc.file_object(id),
  line_count integer NOT NULL DEFAULT 0,
  matched_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'imported' CHECK (status IN ('imported','matched','posted')),
  journal_id uuid REFERENCES fin.journal_entry(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (provider, batch_ref),
  CHECK (net = gross - fees - tax_on_fees)
);

CREATE TABLE IF NOT EXISTS fin.settlement_line (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL REFERENCES fin.settlement_batch(id),
  line_no integer NOT NULL,
  payment_ref varchar(80) NOT NULL,       -- om.payment_intent.gateway_payment_ref or pos.sale_payment.terminal_txn_ref
  txn_date date,
  amount numeric(18,4) NOT NULL,
  fee numeric(18,4) NOT NULL DEFAULT 0,
  tax_on_fee numeric(18,4) NOT NULL DEFAULT 0,
  match_status text NOT NULL DEFAULT 'unmatched'
    CHECK (match_status IN ('unmatched','matched','amount_mismatch','duplicate')),
  matched_source_type varchar(60),
  matched_source_id uuid,
  matched_amount numeric(18,4),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (batch_id, line_no)
);
CREATE INDEX IF NOT EXISTS settlement_line_ref ON fin.settlement_line (payment_ref);

-- ---------- accounting export (I11): idempotent by journal number ----------
CREATE TABLE IF NOT EXISTS fin.accounting_export (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  target varchar(30) NOT NULL DEFAULT 'generic_csv',   -- OD-06 open: no accounting package chosen
  from_date date NOT NULL,
  to_date date NOT NULL,
  journal_count integer NOT NULL,
  new_journal_count integer NOT NULL,
  file_id uuid REFERENCES doc.file_object(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS fin.accounting_export_journal (
  journal_id uuid NOT NULL REFERENCES fin.journal_entry(id),
  target varchar(30) NOT NULL,
  first_export_id uuid NOT NULL REFERENCES fin.accounting_export(id),
  first_exported_at timestamptz NOT NULL DEFAULT now(),
  export_count integer NOT NULL DEFAULT 1,
  PRIMARY KEY (journal_id, target)
);

-- ---------- read views over POS / OMS / INV / PIM (cross-module reads go through rpt views) ----------
CREATE OR REPLACE VIEW rpt.fin_sku_tax AS
  SELECT k.id AS sku_id, k.sku_code, s.hsn_code_id, h.code AS hsn_code
  FROM pim.sku k JOIN pim.style_colour sc ON sc.id = k.style_colour_id JOIN pim.style s ON s.id = sc.style_id
  LEFT JOIN tax.hsn_code h ON h.id = s.hsn_code_id;

CREATE OR REPLACE VIEW rpt.fin_online_order AS
  SELECT o.id, o.order_no, o.customer_id, o.ship_to_name, o.place_of_supply_state, o.currency, o.shipping_charge
  FROM om.online_order o;

CREATE OR REPLACE VIEW rpt.fin_online_order_line AS
  SELECT l.id, l.order_id, l.sku_id, l.qty, l.unit_price, l.tax_rate_pct, l.tax_amount, l.line_total,
         l.fulfilment_location_id
  FROM om.order_line l;

CREATE OR REPLACE VIEW rpt.fin_transfer AS
  SELECT t.id, t.transfer_no, t.from_location_id, t.to_location_id, t.transfer_type, t.status
  FROM inv.transfer_order t;

CREATE OR REPLACE VIEW rpt.fin_payment_receipt AS
  SELECT 'om.payment_intent'::text AS source_type, pi.id AS source_id, pi.gateway_payment_ref AS payment_ref,
         pi.amount, pi.method::text AS method, pi.captured_at::date AS txn_date, NULL::uuid AS location_id
  FROM om.payment_intent pi WHERE pi.gateway_payment_ref IS NOT NULL AND pi.status IN ('captured','refunded')
  UNION ALL
  SELECT 'pos.sale_payment'::text, sp.id, sp.terminal_txn_ref, sp.amount, sp.tender_type, s.business_date, s.location_id
  FROM pos.sale_payment sp JOIN pos.sale s ON s.id = sp.sale_id
  WHERE sp.terminal_txn_ref IS NOT NULL AND sp.status = 'approved' AND s.status = 'completed';

-- ---------- chart of accounts template: retail accounts and posting rules (§6.7, §6.8, §6.13) ----------
INSERT INTO fin.coa_template_account (id, template_code, code, name, account_type, is_control, system_role)
SELECT public.enzi_seed_uuid('coa:STANDARD:' || a.code), 'STANDARD', a.code, a.name, a.t, a.ctl, a.role
FROM (VALUES
  ('1050', 'Cash in hand (stores)', 'asset', true, 'cash_in_hand'),
  ('1150', 'Card settlement clearing', 'asset', true, 'card_clearing'),
  ('1160', 'UPI settlement clearing', 'asset', true, 'upi_clearing'),
  ('1170', 'Payment gateway clearing', 'asset', true, 'gateway_clearing'),
  ('1180', 'Exchange clearing', 'asset', true, 'exchange_clearing'),
  ('2400', 'Output CGST', 'liability', true, 'output_cgst'),
  ('2410', 'Output SGST', 'liability', true, 'output_sgst'),
  ('2420', 'Output IGST', 'liability', true, 'output_igst'),
  ('2500', 'Store credit liability', 'liability', true, 'store_credit_liability'),
  ('2510', 'Loyalty points liability', 'liability', true, 'points_liability'),
  ('2520', 'Customer advances (online)', 'liability', true, 'customer_advance'),
  ('4010', 'Shipping income', 'income', false, 'shipping_income'),
  ('4050', 'Sales returns', 'income', false, 'sales_returns'),
  ('6300', 'Payment processing fees', 'expense', false, 'settlement_fees'),
  ('6400', 'Cash over / short', 'expense', false, 'cash_over_short')
) AS a(code, name, t, ctl, role)
ON CONFLICT (template_code, code) DO NOTHING;

INSERT INTO fin.coa_template_rule (id, template_code, event_type, line_role, side, account_code)
SELECT public.enzi_seed_uuid('coa-rule:STANDARD:' || r.ev || ':' || r.role), 'STANDARD', r.ev, r.role, r.side, r.code
FROM (VALUES
  -- POS sale (§6.7): Dr tenders, Cr revenue + output GST; cash rounding to the rounding account.
  ('pos.sale.completed', 'tender_cash', 'debit', '1050'),
  ('pos.sale.completed', 'tender_card', 'debit', '1150'),
  ('pos.sale.completed', 'tender_upi', 'debit', '1160'),
  ('pos.sale.completed', 'tender_store_credit', 'debit', '2500'),
  ('pos.sale.completed', 'tender_points', 'debit', '2510'),
  ('pos.sale.completed', 'exchange_clearing', 'debit', '1180'),
  ('pos.sale.completed', 'revenue', 'credit', '4000'),
  ('pos.sale.completed', 'output_cgst', 'credit', '2400'),
  ('pos.sale.completed', 'output_sgst', 'credit', '2410'),
  ('pos.sale.completed', 'output_igst', 'credit', '2420'),
  ('pos.sale.completed', 'cash_rounding', 'credit', '7900'),
  -- POS return / exchange credit note: refund to store credit (DQ 9.6), redeemed points restored.
  ('pos.return.completed', 'sales_returns', 'debit', '4050'),
  ('pos.return.completed', 'output_cgst', 'debit', '2400'),
  ('pos.return.completed', 'output_sgst', 'debit', '2410'),
  ('pos.return.completed', 'output_igst', 'debit', '2420'),
  ('pos.return.completed', 'store_credit_liability', 'credit', '2500'),
  ('pos.return.completed', 'points_liability', 'credit', '2510'),
  ('pos.return.completed', 'exchange_clearing', 'credit', '1180'),
  -- Session reconciliation (§6.13): differences to cash over / short.
  ('pos.session.reconciled', 'cash_over_short', 'debit', '6400'),
  ('pos.session.reconciled', 'tender_cash', 'debit', '1050'),
  ('pos.session.reconciled', 'tender_card', 'debit', '1150'),
  ('pos.session.reconciled', 'tender_upi', 'debit', '1160'),
  -- Online order (§6.8): the captured payment is an advance until the GST invoice at dispatch.
  ('om.order.paid', 'gateway_clearing', 'debit', '1170'),
  ('om.order.paid', 'customer_advance', 'credit', '2520'),
  ('om.fulfilment.shipped', 'customer_advance', 'debit', '2520'),
  ('om.fulfilment.shipped', 'revenue', 'credit', '4000'),
  ('om.fulfilment.shipped', 'shipping_income', 'credit', '4010'),
  ('om.fulfilment.shipped', 'output_cgst', 'credit', '2400'),
  ('om.fulfilment.shipped', 'output_sgst', 'credit', '2410'),
  ('om.fulfilment.shipped', 'output_igst', 'credit', '2420'),
  -- Inter-GSTIN stock transfer invoice: output tax at the sending GSTIN, input credit at the receiving one.
  ('inv.transfer.dispatched', 'input_tax', 'debit', '1400'),
  ('inv.transfer.dispatched', 'output_cgst', 'credit', '2400'),
  ('inv.transfer.dispatched', 'output_sgst', 'credit', '2410'),
  ('inv.transfer.dispatched', 'output_igst', 'credit', '2420'),
  -- Settlement batches: Dr bank (net), fees and GST on fees, Cr the clearing account.
  ('fin.settlement.posted', 'bank', 'debit', '1100'),
  ('fin.settlement.posted', 'settlement_fees', 'debit', '6300'),
  ('fin.settlement.posted', 'input_tax', 'debit', '1400'),
  ('fin.settlement.posted', 'card_clearing', 'credit', '1150'),
  ('fin.settlement.posted', 'upi_clearing', 'credit', '1160'),
  ('fin.settlement.posted', 'gateway_clearing', 'credit', '1170')
) AS r(ev, role, side, code)
ON CONFLICT (template_code, event_type, line_role) DO NOTHING;

-- ---------- messaging (I4-I6): email fallback for failed transactional WhatsApp messages ----------
ALTER TABLE msg.message ADD COLUMN IF NOT EXISTS fallback_recipient varchar(200);  -- PII
ALTER TABLE msg.message ADD COLUMN IF NOT EXISTS fallback_message_id uuid REFERENCES msg.message(id);
CREATE INDEX IF NOT EXISTS message_provider_id_idx ON msg.message (provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- ---------- permissions (§11.3 "Tax config, posting rules" family; §8.2 fin.tax.*) ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:fin.tax.view'), 'fin.tax.view', 'View tax documents, e-invoices and e-way bills', false),
  (public.enzi_seed_uuid('perm:fin.tax.manage'), 'fin.tax.manage', 'Request IRNs, retry GST provider calls', true),
  (public.enzi_seed_uuid('perm:fin.eway.request'), 'fin.eway.request', 'Request e-way bills for stock movements', false),
  (public.enzi_seed_uuid('perm:fin.settlement.view'), 'fin.settlement.view', 'View settlement batches', false),
  (public.enzi_seed_uuid('perm:fin.settlement.manage'), 'fin.settlement.manage', 'Import, match and post settlement batches', true),
  (public.enzi_seed_uuid('perm:fin.export.run'), 'fin.export.run', 'Export journals to accounting software', true)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant('FINANCE_CONTROLLER', ARRAY['fin.tax.view','fin.tax.manage','fin.eway.request',
  'fin.settlement.view','fin.settlement.manage','fin.export.run']);
SELECT public.enzi_grant('AP_ACCOUNTANT', ARRAY['fin.tax.view','fin.eway.request','fin.settlement.view',
  'fin.settlement.manage','fin.export.run']);
SELECT public.enzi_grant('EXTERNAL_REVIEWER', ARRAY['fin.tax.view','fin.settlement.view']);
SELECT public.enzi_grant('FOUNDER', ARRAY['fin.tax.view','fin.settlement.view']);
SELECT public.enzi_grant(code, ARRAY['fin.tax.view','fin.eway.request'])
FROM iam.role WHERE code IN ('WAREHOUSE_SUPERVISOR','HO_INVENTORY_CONTROLLER');
