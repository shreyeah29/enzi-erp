-- 0025: cross-module follow-ups.
--   1. FIN landed-cost adjustment (spec §4.7 (c) "Late charges after finalisation create an adjustment allocation"):
--      a late LGX charge posts `fin.landed_cost_adjustment`, one per LGX posting. Dr inventory for the part INV
--      revalued on stock, Dr COGS for the part on goods already sold, Cr freight/clearing accrual and duty payable.
--   2. §4.7 (f) / §11.3: customs duty amounts are entered by Finance (India), not by the Logistics Coordinator.

-- ---------- 1. landed-cost adjustment ----------
ALTER TABLE fin.landed_cost_posting DROP CONSTRAINT IF EXISTS landed_cost_posting_kind_check;
ALTER TABLE fin.landed_cost_posting ADD CONSTRAINT landed_cost_posting_kind_check
  CHECK (kind IN ('accrual','final','adjustment'));
ALTER TABLE fin.landed_cost_posting ADD COLUMN IF NOT EXISTS source_posting_id uuid;  -- LGX posting id (adjustments)
ALTER TABLE fin.landed_cost_posting ADD COLUMN IF NOT EXISTS cogs_amount numeric(18,4) NOT NULL DEFAULT 0;
-- One accrual and one final per shipment; any number of adjustments, one per LGX posting.
ALTER TABLE fin.landed_cost_posting DROP CONSTRAINT IF EXISTS landed_cost_posting_shipment_id_kind_key;
CREATE UNIQUE INDEX IF NOT EXISTS landed_cost_posting_once
  ON fin.landed_cost_posting (shipment_id, kind) WHERE kind <> 'adjustment';
CREATE UNIQUE INDEX IF NOT EXISTS landed_cost_posting_adjustment_once
  ON fin.landed_cost_posting (shipment_id, source_posting_id) WHERE kind = 'adjustment';

INSERT INTO fin.coa_template_rule (id, template_code, event_type, line_role, side, account_code)
SELECT public.enzi_seed_uuid('coa-rule:STANDARD:' || r.ev || ':' || r.role), 'STANDARD', r.ev, r.role, r.side, r.code
FROM (VALUES
  ('fin.landed_cost_adjustment', 'inventory', 'debit', '1300'),
  ('fin.landed_cost_adjustment', 'cogs', 'debit', '5000'),
  ('fin.landed_cost_adjustment', 'landed_cost_accrual', 'credit', '2300'),
  ('fin.landed_cost_adjustment', 'duty_payable', 'credit', '2310')
) AS r(ev, role, side, code)
ON CONFLICT (template_code, event_type, line_role) DO NOTHING;

-- Entities whose chart was already instantiated get the new rules too (approved, as template rules are), from the
-- date their landed-cost rules start.
INSERT INTO fin.posting_rule (id, legal_entity_id, event_type, line_role, side, account_id, valid_from, status)
SELECT public.enzi_seed_uuid('posting-rule:' || lc.legal_entity_id || ':' || t.event_type || ':' || t.line_role),
       lc.legal_entity_id, t.event_type, t.line_role, t.side, a.id, lc.valid_from, 'approved'
FROM (SELECT legal_entity_id, min(valid_from) AS valid_from FROM fin.posting_rule
      WHERE event_type = 'fin.landed_cost' AND status = 'approved' GROUP BY legal_entity_id) lc
JOIN fin.coa_template_rule t ON t.template_code = 'STANDARD' AND t.event_type = 'fin.landed_cost_adjustment'
JOIN fin.account a ON a.legal_entity_id = lc.legal_entity_id AND a.code = t.account_code
WHERE NOT EXISTS (SELECT 1 FROM fin.posting_rule p WHERE p.legal_entity_id = lc.legal_entity_id
                  AND p.event_type = t.event_type AND p.line_role = t.line_role AND p.status = 'approved')
ON CONFLICT (id) DO NOTHING;

-- ---------- 2. customs duty entry is Finance's ----------
-- §4.7 (f): Logistics Coordinator = shipments, documents, events; Finance (India) = customs entry duty amounts.
-- §11.3 "Shipments, customs, landed cost": AP / FIN CTRL hold C(duty). The coordinator keeps lgx.customs.clear.
DELETE FROM iam.role_permission rp
USING iam.role r, iam.permission p
WHERE rp.role_id = r.id AND rp.permission_id = p.id
  AND r.code = 'LOGISTICS_COORDINATOR' AND p.code = 'lgx.customs.manage';
