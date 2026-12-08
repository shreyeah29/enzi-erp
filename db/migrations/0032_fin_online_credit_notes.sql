-- 0032 FIN online credit notes, RTO refunds and exchange settlement (spec §4.12 (c), §4.13, §6.8, §6.9, §5.10.4):
--   1. Online returns (`rtn.return.completed`, channel online): GST credit note against the fulfilment invoice
--      (ECOM_CREDIT_NOTE series of the invoicing GSTIN). Journal: Dr sales returns + output GST, Cr store credit
--      liability (the refund, DQ 9.6) and Cr exchange clearing (the value of exchanged units, applied to the
--      replacement order).
--   2. RTO (`om.fulfilment.rto_received`): credit note against the fulfilment invoice; Dr sales returns + output GST,
--      Cr store credit liability (OD-09 default) or Cr gateway clearing (refund to the original method).
--   3. Online exchange replacement released by RTN (`om.order.paid` with settlement = exchange): Dr exchange clearing,
--      Cr customer advance; the replacement's invoice at dispatch then consumes the advance as for any paid order.

INSERT INTO fin.coa_template_rule (id, template_code, event_type, line_role, side, account_code)
SELECT public.enzi_seed_uuid('coa-rule:STANDARD:' || r.ev || ':' || r.role), 'STANDARD', r.ev, r.role, r.side, r.code
FROM (VALUES
  ('rtn.return.completed', 'sales_returns', 'debit', '4050'),
  ('rtn.return.completed', 'output_cgst', 'debit', '2400'),
  ('rtn.return.completed', 'output_sgst', 'debit', '2410'),
  ('rtn.return.completed', 'output_igst', 'debit', '2420'),
  ('rtn.return.completed', 'store_credit_liability', 'credit', '2500'),
  ('rtn.return.completed', 'exchange_clearing', 'credit', '1180'),
  ('om.fulfilment.rto_received', 'sales_returns', 'debit', '4050'),
  ('om.fulfilment.rto_received', 'output_cgst', 'debit', '2400'),
  ('om.fulfilment.rto_received', 'output_sgst', 'debit', '2410'),
  ('om.fulfilment.rto_received', 'output_igst', 'debit', '2420'),
  ('om.fulfilment.rto_received', 'store_credit_liability', 'credit', '2500'),
  ('om.fulfilment.rto_received', 'gateway_clearing', 'credit', '1170'),
  ('om.order.paid', 'exchange_clearing', 'debit', '1180')
) AS r(ev, role, side, code)
ON CONFLICT (template_code, event_type, line_role) DO NOTHING;

-- Entities whose chart was already instantiated get the new rules too (approved, as template rules are), from the
-- date their first approved rule starts (as 0025 and 0029 did).
INSERT INTO fin.posting_rule (id, legal_entity_id, event_type, line_role, side, account_id, valid_from, status)
SELECT public.enzi_seed_uuid('posting-rule:' || e.legal_entity_id || ':' || t.event_type || ':' || t.line_role),
       e.legal_entity_id, t.event_type, t.line_role, t.side, a.id, e.valid_from, 'approved'
FROM (SELECT legal_entity_id, min(valid_from) AS valid_from FROM fin.posting_rule
      WHERE status = 'approved' GROUP BY legal_entity_id) e
JOIN fin.coa_template_rule t ON t.template_code = 'STANDARD' AND (
       (t.event_type IN ('rtn.return.completed','om.fulfilment.rto_received')
          AND t.line_role IN ('sales_returns','output_cgst','output_sgst','output_igst','store_credit_liability',
                              'exchange_clearing','gateway_clearing'))
    OR (t.event_type = 'om.order.paid' AND t.line_role = 'exchange_clearing'))
JOIN fin.account a ON a.legal_entity_id = e.legal_entity_id AND a.code = t.account_code
WHERE NOT EXISTS (SELECT 1 FROM fin.posting_rule p WHERE p.legal_entity_id = e.legal_entity_id
                  AND p.event_type = t.event_type AND p.line_role = t.line_role AND p.status = 'approved')
ON CONFLICT (id) DO NOTHING;

-- One event may now post more than one journal (an online return's credit note and its COGS reversal; an RTO's stock
-- reversal and its credit note), each under its own posting key, which stays the idempotency guarantee
-- (journal_posting_key_uq). The per-event uniqueness becomes per event and posting key.
DROP INDEX IF EXISTS fin.journal_source_event_uq;
CREATE UNIQUE INDEX IF NOT EXISTS journal_source_event_key_uq
  ON fin.journal_entry (source_event_id, legal_entity_id, coalesce(posting_key, ''))
  WHERE source_event_id IS NOT NULL;
