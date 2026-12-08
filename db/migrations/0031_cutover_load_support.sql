-- 0031: cut-over data load support (spec §15 "Migration / cut-over rehearsal", §14.2 M2 in-flight PO capture, OD-46).
-- The loader in tools/cutover/ writes only through the HTTP API. Two small additions make that possible:
--   1. Opening stock is loaded as INV stock adjustments with reason OPENING_STOCK. An adjustment line may now carry a
--      unit cost, so the opening quantity is valued at the cut-over cost instead of the (empty) weighted average.
--      The API allows a unit cost only on OPENING_STOCK adjustments, where it is required (adjustment.service.ts).
--   2. A CUTOVER_LOADER role bundles the maker permissions the loader needs. It holds no approval rights:
--      every approval it raises (prices, bank details, tax rules, opening stock) is decided by a second person.

-- ---------- 1. valued opening-stock adjustments ----------
ALTER TABLE inv.adjustment_line ADD COLUMN IF NOT EXISTS unit_cost numeric(18,4);
DO $$ BEGIN
  ALTER TABLE inv.adjustment_line ADD CONSTRAINT adjustment_line_unit_cost_check
    CHECK (unit_cost IS NULL OR (unit_cost >= 0 AND qty_delta > 0));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

INSERT INTO org.reason_code (id, domain, code, description, requires_note) VALUES
  (public.enzi_seed_uuid('rc:adjustment:OPENING_STOCK'), 'adjustment', 'OPENING_STOCK',
   'Opening stock loaded at cut-over (valued at the cut-over unit cost)', true)
ON CONFLICT DO NOTHING;

-- ---------- 2. cut-over loader role ----------
INSERT INTO iam.role (id, code, name, is_system, default_scope) VALUES
  (public.enzi_seed_uuid('role:CUTOVER_LOADER'), 'CUTOVER_LOADER', 'Cut-over data loader (maker only)', true, 'global')
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant('CUTOVER_LOADER', ARRAY[
  'org.legal_entity.view','org.location.view','wf.approval.view',
  'pim.style.view','pim.style.manage','pim.range.manage','pim.price.view','pim.price.propose','pim.report.export',
  'src.supplier.view','src.supplier.manage','src.supplier.bank.manage','src.po.view','src.po.legacy_capture',
  'tax.config.view','tax.config.propose',
  'inv.stock.view','inv.valuation.view','inv.adjustment.view','inv.adjustment.request']);
