-- 0029 FIN gaps (spec §4.16, §5.10.4, §6.7, §6.8, §8.2 FIN "tax/gstr1-export", §13.3):
--   1. COGS on sales and returns: Dr COGS / Cr inventory on `pos.sale.completed` and `om.fulfilment.shipped`, and the
--      reversal on store returns (`pos.return.completed`), online returns (`rtn.return.completed`) and RTO receipts
--      (`om.fulfilment.rto_received`), at the value INV recorded on the stock movements (§5.10.4 "COGS" /
--      "COGS reversal"). FIN reads the movement values through rpt.fin_stock_cost (FIN cannot import INV).
--   2. Customer advance release on OMS cancellation refunds (`om.order_line.cancelled`): Dr customer advance,
--      Cr store credit liability (OD-09 default) or Cr gateway clearing (refund to the original method).
--   3. GSTR-1 export register (tax.gst_return) and the B2CL threshold setting.
--   4. Re-encryption of RESTRICTED columns: hr.payroll_result (insert-only) accepts a ciphertext-only update from the
--      platform re-encryption job.

-- ---------- 1 + 2. chart template rules ----------
INSERT INTO fin.coa_template_rule (id, template_code, event_type, line_role, side, account_code)
SELECT public.enzi_seed_uuid('coa-rule:STANDARD:' || r.ev || ':' || r.role), 'STANDARD', r.ev, r.role, r.side, r.code
FROM (VALUES
  ('pos.sale.completed', 'cogs', 'debit', '5000'),
  ('pos.sale.completed', 'inventory', 'credit', '1300'),
  ('pos.return.completed', 'inventory', 'debit', '1300'),
  ('pos.return.completed', 'cogs', 'credit', '5000'),
  ('om.fulfilment.shipped', 'cogs', 'debit', '5000'),
  ('om.fulfilment.shipped', 'inventory', 'credit', '1300'),
  ('rtn.return.completed', 'inventory', 'debit', '1300'),
  ('rtn.return.completed', 'cogs', 'credit', '5000'),
  ('om.fulfilment.rto_received', 'inventory', 'debit', '1300'),
  ('om.fulfilment.rto_received', 'cogs', 'credit', '5000'),
  ('om.order_line.cancelled', 'customer_advance', 'debit', '2520'),
  ('om.order_line.cancelled', 'store_credit_liability', 'credit', '2500'),
  ('om.order_line.cancelled', 'gateway_clearing', 'credit', '1170')
) AS r(ev, role, side, code)
ON CONFLICT (template_code, event_type, line_role) DO NOTHING;

-- Entities whose chart was already instantiated get the new rules too (approved, as template rules are), from the
-- date their first approved rule starts (as 0025 did for the landed-cost adjustment).
INSERT INTO fin.posting_rule (id, legal_entity_id, event_type, line_role, side, account_id, valid_from, status)
SELECT public.enzi_seed_uuid('posting-rule:' || e.legal_entity_id || ':' || t.event_type || ':' || t.line_role),
       e.legal_entity_id, t.event_type, t.line_role, t.side, a.id, e.valid_from, 'approved'
FROM (SELECT legal_entity_id, min(valid_from) AS valid_from FROM fin.posting_rule
      WHERE status = 'approved' GROUP BY legal_entity_id) e
JOIN fin.coa_template_rule t ON t.template_code = 'STANDARD' AND (
       (t.event_type IN ('pos.sale.completed','pos.return.completed','om.fulfilment.shipped')
          AND t.line_role IN ('cogs','inventory'))
    OR t.event_type IN ('rtn.return.completed','om.fulfilment.rto_received','om.order_line.cancelled'))
JOIN fin.account a ON a.legal_entity_id = e.legal_entity_id AND a.code = t.account_code
WHERE NOT EXISTS (SELECT 1 FROM fin.posting_rule p WHERE p.legal_entity_id = e.legal_entity_id
                  AND p.event_type = t.event_type AND p.line_role = t.line_role AND p.status = 'approved')
ON CONFLICT (id) DO NOTHING;

-- ---------- read views over INV / RTN (cross-module reads go through rpt views) ----------
-- Stock movement values per source document: FIN posts COGS at the value INV recorded (weighted average, OD-45).
CREATE OR REPLACE VIEW rpt.fin_stock_cost AS
  SELECT m.source_type, m.source_id, m.source_line_id, m.movement_type, m.owner_legal_entity_id, m.sku_id,
         m.location_id, m.stock_status, m.qty, m.unit_cost, m.value, m.currency, m.business_date
  FROM inv.stock_movement m;

-- The WMS receipt of a customer return (its `sale_return` movements are the restocked goods).
CREATE OR REPLACE VIEW rpt.fin_return AS
  SELECT r.id, r.return_no, r.channel, r.location_id, r.receipt_id, r.original_type, r.original_id
  FROM rtn.return_request r;

-- ---------- 3. GSTR-1 export register ----------
INSERT INTO fin.setting (id, legal_entity_id, key, value) VALUES
  -- [ASM OD-30] B2CL = inter-state B2C invoices above this value (INR); smaller B2C supplies are summarised in B2CS.
  (public.enzi_seed_uuid('fin-setting:gst.b2cl_threshold'), NULL, 'gst.b2cl_threshold', '100000')
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS tax.gst_return (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  tax_registration_id uuid NOT NULL REFERENCES org.tax_registration(id),
  return_type text NOT NULL CHECK (return_type IN ('GSTR1')),
  period char(7) NOT NULL CHECK (period ~ '^\d{4}-\d{2}$'),     -- YYYY-MM
  document_count integer NOT NULL DEFAULT 0,
  summary jsonb NOT NULL DEFAULT '{}',
  json_file_id uuid REFERENCES doc.file_object(id),
  csv_file_id uuid REFERENCES doc.file_object(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS gst_return_registration ON tax.gst_return (tax_registration_id, return_type, period);

-- ---------- 4. re-encryption of insert-only RESTRICTED rows ----------
-- hr.payroll_result stays insert-only, except that the platform re-encryption job (session flag enzi.reencrypt) may
-- replace the ciphertext columns and nothing else.
CREATE OR REPLACE FUNCTION hr.payroll_result_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_setting('enzi.reencrypt', true) = 'on'
     AND NOT public.enzi_changed_except(to_jsonb(OLD), to_jsonb(NEW),
                                        ARRAY['gross_enc','net_enc','employer_cost_enc']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% rows are immutable once recorded', TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END $$;
DROP TRIGGER IF EXISTS payroll_result_guard ON hr.payroll_result;
CREATE TRIGGER payroll_result_guard BEFORE UPDATE OR DELETE ON hr.payroll_result
  FOR EACH ROW EXECUTE FUNCTION hr.payroll_result_guard();
