-- 0024 CTL M4: morning dashboard, KPI definitions and scheduled report packs (spec §4.18, §5.21, §7.9, §7.10,
-- §11.3 "Dashboards and report packs", §12.5, AC-44). CTL reads other modules only through the rpt views below.

-- ---------- KPI definitions (versioned formulas, OD-39) ----------
CREATE TABLE IF NOT EXISTS ctl.kpi_definition (
  id uuid PRIMARY KEY,
  code varchar(40) NOT NULL CHECK (code IN ('SALES_BY_CHANNEL','STOCK_OUTS','ORDERS_NOT_SHIPPED','LATE_POS','RETURNS_RATE')),
  version integer NOT NULL CHECK (version > 0),
  name varchar(120) NOT NULL,
  sql_view varchar(120) NOT NULL,
  definition_text text NOT NULL,
  params jsonb NOT NULL DEFAULT '{}',
  -- default = the spec's §12.5 default, in force until the Founder approves a definition (OD-39)
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','default','approved','retired')),
  approved_by uuid REFERENCES iam."user"(id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (code, version),
  CHECK (status <> 'approved' OR approved_by IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS kpi_definition_one_active ON ctl.kpi_definition (code) WHERE status IN ('default','approved');

-- ---------- morning dashboard snapshot (06:30 IST, §7.9) ----------
CREATE TABLE IF NOT EXISTS ctl.dashboard_snapshot (
  id uuid PRIMARY KEY,
  business_date date NOT NULL,
  scope_key varchar(40) NOT NULL,          -- 'all' or the legal entity id
  legal_entity_id uuid REFERENCES org.legal_entity(id),
  data jsonb NOT NULL,
  taken_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (business_date, scope_key)
);

-- ---------- report packs (§5.21) ----------
CREATE TABLE IF NOT EXISTS ctl.report_schedule (
  id uuid PRIMARY KEY,
  report_code varchar(40) NOT NULL CHECK (report_code IN ('DAILY_SALES','WEEKLY_STOCK_HEALTH','WEEKLY_SUPPLIER_PERF','MONTHLY_PNL_PACK')),
  name varchar(120) NOT NULL,
  trigger text NOT NULL DEFAULT 'cron' CHECK (trigger IN ('cron','period_soft_close')),
  cron varchar(60),
  timezone varchar(60) NOT NULL DEFAULT 'Asia/Kolkata',
  legal_entity_id uuid REFERENCES org.legal_entity(id),
  recipients uuid[] NOT NULL DEFAULT '{}',              -- named users (OD-49)
  recipient_role_codes text[] NOT NULL DEFAULT '{}',    -- every active holder of these roles (OD-49 default)
  formats text[] NOT NULL DEFAULT '{html,csv}',
  active boolean NOT NULL DEFAULT true,
  last_slot_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (trigger <> 'cron' OR cron IS NOT NULL),
  CHECK (formats <@ ARRAY['html','csv']::text[] AND cardinality(formats) > 0)
);

CREATE TABLE IF NOT EXISTS ctl.report_run (
  id uuid PRIMARY KEY,
  schedule_id uuid REFERENCES ctl.report_schedule(id),
  report_code varchar(40) NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('schedule','event','manual')),
  slot_key varchar(120) NOT NULL,
  legal_entity_id uuid REFERENCES org.legal_entity(id),
  run_at timestamptz NOT NULL DEFAULT now(),
  parameters jsonb NOT NULL DEFAULT '{}',
  summary jsonb NOT NULL DEFAULT '{}',
  file_ids uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','failed')),
  error text,
  completed_at timestamptz,
  requested_by uuid REFERENCES iam."user"(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS report_run_slot ON ctl.report_run (schedule_id, slot_key) WHERE schedule_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS report_run_code_idx ON ctl.report_run (report_code, run_at DESC);

CREATE TABLE IF NOT EXISTS ctl.report_delivery (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES ctl.report_run(id),
  user_id uuid NOT NULL REFERENCES iam."user"(id),
  channel text NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
  recipient varchar(320),
  message_id uuid REFERENCES msg.message(id),
  attempt smallint NOT NULL DEFAULT 1,
  status text NOT NULL CHECK (status IN ('queued','skipped_no_permission','skipped_no_email')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS report_delivery_run_idx ON ctl.report_delivery (run_id);

-- ---------- reporting views read by CTL (§7.10). Cross-module reads go through rpt views. ----------
-- Net sales lines excluding GST. Store: completed POS documents (returns are negative lines). Online: counted at
-- dispatch (§12.5), the tax-inclusive line total less its GST, pro rata to the dispatched quantity.
CREATE OR REPLACE VIEW rpt.ctl_sales_line_v AS
  SELECT 'store'::text AS channel, s.location_id, l.legal_entity_id, s.business_date, sl.sku_id, sl.qty,
         sl.taxable_amount AS net_amount, sl.tax_amount, 'pos.sale'::text AS source_type, s.id AS source_id
  FROM pos.sale s JOIN pos.sale_line sl ON sl.sale_id = s.id JOIN org.location l ON l.id = s.location_id
  WHERE s.status = 'completed'
  UNION ALL
  SELECT 'online'::text, f.location_id, l.legal_entity_id, (f.shipped_at AT TIME ZONE 'Asia/Kolkata')::date, ol.sku_id, fl.qty,
         round((ol.line_total - ol.tax_amount) * fl.qty / NULLIF(ol.qty, 0), 4),
         round(ol.tax_amount * fl.qty / NULLIF(ol.qty, 0), 4), 'om.fulfilment'::text, f.id
  FROM om.fulfilment f JOIN om.fulfilment_line fl ON fl.fulfilment_id = f.id AND fl.status = 'active'
  JOIN om.order_line ol ON ol.id = fl.order_line_id JOIN org.location l ON l.id = f.location_id
  WHERE f.shipped_at IS NOT NULL AND f.status <> 'cancelled';

-- Returned units. Store: negative POS lines. Online: units received back by the warehouse (RTN).
CREATE OR REPLACE VIEW rpt.ctl_return_line_v AS
  SELECT 'store'::text AS channel, s.location_id, l.legal_entity_id, s.business_date AS return_date, sl.sku_id,
         -sl.qty AS qty, -sl.taxable_amount AS net_amount
  FROM pos.sale s JOIN pos.sale_line sl ON sl.sale_id = s.id JOIN org.location l ON l.id = s.location_id
  WHERE s.status = 'completed' AND sl.qty < 0
  UNION ALL
  SELECT 'online'::text, r.location_id, l.legal_entity_id, (r.received_at AT TIME ZONE 'Asia/Kolkata')::date, rl.sku_id,
         coalesce(rl.qty_received, rl.qty), coalesce(rl.credit_amount, 0)
  FROM rtn.return_request r JOIN rtn.return_line rl ON rl.return_id = r.id LEFT JOIN org.location l ON l.id = r.location_id
  WHERE r.channel = 'online' AND r.received_at IS NOT NULL AND r.status IN ('received','inspected','completed');

-- Current SKU stock per location (available status), joined to the latest store norm and the product status.
CREATE OR REPLACE VIEW rpt.ctl_stock_position_v AS
  WITH bal AS (
    SELECT location_id, sku_id, sum(qty_on_hand) AS on_hand, sum(qty_on_hand - qty_reserved) AS free
    FROM inv.stock_balance WHERE item_type = 'sku' AND stock_status = 'available' GROUP BY location_id, sku_id
  ), norm AS (
    SELECT DISTINCT ON (location_id, sku_id) location_id, sku_id, max_qty
    FROM rpl.stock_norm WHERE valid_from <= current_date ORDER BY location_id, sku_id, valid_from DESC
  )
  SELECT coalesce(b.location_id, n.location_id) AS location_id, coalesce(b.sku_id, n.sku_id) AS sku_id,
         l.legal_entity_id, l.code AS location_code, l.name AS location_name, l.type AS location_type,
         l.is_online_fulfilment, (k.status = 'active' AND st.status = 'active') AS sku_active, k.sku_code,
         st.style_code, st.season_id, se.code AS season_code,
         coalesce(b.on_hand, 0) AS on_hand, coalesce(b.free, 0) AS free_qty, n.max_qty AS norm_max_qty
  FROM bal b FULL JOIN norm n ON n.location_id = b.location_id AND n.sku_id = b.sku_id
  JOIN org.location l ON l.id = coalesce(b.location_id, n.location_id)
  JOIN pim.sku k ON k.id = coalesce(b.sku_id, n.sku_id)
  JOIN pim.style_colour sc ON sc.id = k.style_colour_id JOIN pim.style st ON st.id = sc.style_id
  LEFT JOIN pim.season se ON se.id = st.season_id;

-- Latest receipt and latest sale per SKU and location (stock health: aged and dead stock).
CREATE OR REPLACE VIEW rpt.ctl_stock_age_v AS
  SELECT sku_id, location_id,
         max(posted_at) FILTER (WHERE qty > 0 AND movement_type IN ('import_receipt','putaway','qc_release','transfer_receipt',
                                 'ownership_transfer_in','adjustment_gain','count_variance','sale_return','rto_receipt')) AS last_receipt_at,
         max(posted_at) FILTER (WHERE movement_type IN ('sale','online_dispatch')) AS last_sale_at
  FROM inv.stock_movement WHERE item_type = 'sku' AND stock_status = 'available'
  GROUP BY sku_id, location_id;

-- Paid online orders with an unshipped, uncancelled line (§12.5).
CREATE OR REPLACE VIEW rpt.ctl_open_online_order_v AS
  SELECT o.id AS order_id, o.order_no, o.paid_at,
         (min(l.legal_entity_id::text))::uuid AS legal_entity_id,
         count(*) AS open_lines, sum(ol.qty) AS open_units
  FROM om.online_order o JOIN om.order_line ol ON ol.order_id = o.id
  LEFT JOIN org.location l ON l.id = ol.fulfilment_location_id
  WHERE o.paid_at IS NOT NULL AND ol.status IN ('confirmed','allocated','picked','packed')
  GROUP BY o.id, o.order_no, o.paid_at;

-- PO lines with supplier and dates (late POs, supplier performance).
CREATE OR REPLACE VIEW rpt.ctl_po_line_v AS
  SELECT po.id AS po_id, po.po_no, po.legal_entity_id, po.supplier_id, s.supplier_code, s.legal_name AS supplier_name,
         po.status AS po_status, po.grace_days, pl.id AS po_line_id, pl.status AS line_status,
         coalesce(pl.ex_factory_date, po.ex_factory_date) AS ex_factory_date,
         pl.qty_ordered, pl.qty_shipped, pl.qty_received, pl.qty_cancelled,
         greatest(pl.qty_ordered - pl.qty_shipped - pl.qty_cancelled, 0) AS open_qty,
         (SELECT min(m.at) FROM src.po_line_movement m WHERE m.po_line_id = pl.id AND m.kind = 'shipped') AS first_shipped_at,
         (SELECT max(m.at) FROM src.po_line_movement m WHERE m.po_line_id = pl.id AND m.kind = 'received') AS last_received_at
  FROM src.purchase_order po JOIN src.po_line pl ON pl.po_id = po.id JOIN src.supplier s ON s.id = po.supplier_id;

CREATE OR REPLACE VIEW rpt.ctl_inspection_v AS
  SELECT i.id, i.inspection_no, i.inspection_type, i.po_id, i.supplier_id, i.legal_entity_id, i.result, i.performed_at
  FROM qa.inspection i WHERE i.status IN ('submitted','closed') AND i.result IN ('pass','fail');

CREATE OR REPLACE VIEW rpt.ctl_production_penalty_v AS
  SELECT d.id, d.po_id, d.supplier_id, d.legal_entity_id, d.detected_on, d.days_late, d.penalty_amount, d.penalty_currency,
         d.penalty_status
  FROM prd.delay d;

-- Income and expense from posted journals in functional currency (monthly P&L pack, §4.17).
CREATE OR REPLACE VIEW rpt.ctl_gl_pnl_v AS
  SELECT je.legal_entity_id, je.journal_date, a.code AS account_code, a.name AS account_name, a.account_type,
         jl.location_id, jl.channel,
         CASE WHEN a.account_type = 'income' THEN jl.credit - jl.debit ELSE jl.debit - jl.credit END AS amount
  FROM fin.journal_entry je JOIN fin.journal_line jl ON jl.journal_id = je.id JOIN fin.account a ON a.id = jl.account_id
  WHERE je.status IN ('posted','reversed') AND a.account_type IN ('income','expense');

-- ---------- seed: KPI definitions (spec §12.5 defaults, [ASM until OD-39]) ----------
INSERT INTO ctl.kpi_definition (id, code, version, name, sql_view, definition_text, params, status) VALUES
  (public.enzi_seed_uuid('kpi:SALES_BY_CHANNEL:1'), 'SALES_BY_CHANNEL', 1, 'Sales by channel', 'rpt.ctl_sales_line_v',
   'Net sales (excluding GST) for the business date: Store (per store) and Online. Online counted at dispatch. Also month to date.',
   '{"onlineCountedAt":"dispatch"}', 'default'),
  (public.enzi_seed_uuid('kpi:STOCK_OUTS:1'), 'STOCK_OUTS', 1, 'Stock-outs', 'rpt.ctl_stock_position_v',
   'Count of active SKUs with available = 0 at a store whose stock norm max > 0, plus online-unavailable SKUs of active styles (no free stock at any online fulfilment location that carries the SKU).',
   '{}', 'default'),
  (public.enzi_seed_uuid('kpi:ORDERS_NOT_SHIPPED:1'), 'ORDERS_NOT_SHIPPED', 1, 'Orders not shipped', 'rpt.ctl_open_online_order_v',
   'Paid online orders with any unshipped, uncancelled line, bucketed by hours since payment: < 24, 24-48, > 48.',
   '{"bucketHours":[24,48]}', 'default'),
  (public.enzi_seed_uuid('kpi:LATE_POS:1'), 'LATE_POS', 1, 'Late POs', 'rpt.ctl_po_line_v',
   'Approved POs with open quantity whose ex-factory date is past, by supplier.',
   '{"includeGraceDays":false}', 'default'),
  (public.enzi_seed_uuid('kpi:RETURNS_RATE:1'), 'RETURNS_RATE', 1, 'Returns rate', 'rpt.ctl_return_line_v',
   'Units returned / units sold, rolling 30 days, per channel.',
   '{"windowDays":30}', 'default')
ON CONFLICT (code, version) DO NOTHING;

-- ---------- seed: the four packs (§7.9 times; recipients OD-49 default: Founder + leadership, plus §11.3 roles) ----------
INSERT INTO ctl.report_schedule (id, report_code, name, trigger, cron, recipient_role_codes) VALUES
  (public.enzi_seed_uuid('rptsched:DAILY_SALES'), 'DAILY_SALES', 'Daily sales summary', 'cron', '0 7 * * *',
   ARRAY['FOUNDER','LEADERSHIP_VIEWER']),
  (public.enzi_seed_uuid('rptsched:WEEKLY_STOCK_HEALTH'), 'WEEKLY_STOCK_HEALTH', 'Weekly stock health', 'cron', '0 7 * * 1',
   ARRAY['FOUNDER','LEADERSHIP_VIEWER','HO_INVENTORY_CONTROLLER']),
  (public.enzi_seed_uuid('rptsched:WEEKLY_SUPPLIER_PERF'), 'WEEKLY_SUPPLIER_PERF', 'Weekly supplier performance', 'cron', '0 7 * * 1',
   ARRAY['FOUNDER','LEADERSHIP_VIEWER','SOURCING_MANAGER','SOURCING_LEAD']),
  (public.enzi_seed_uuid('rptsched:MONTHLY_PNL_PACK'), 'MONTHLY_PNL_PACK', 'Monthly P&L pack', 'period_soft_close', NULL,
   ARRAY['FOUNDER','LEADERSHIP_VIEWER','FINANCE_CONTROLLER'])
ON CONFLICT (id) DO NOTHING;

-- ---------- message template (inserted here: MessagingService.createTemplate cannot take variables yet) ----------
INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status) VALUES
  (public.enzi_seed_uuid('tpl:CTL_REPORT_PACK:email'), 'CTL_REPORT_PACK', 'email', '{{title}}: {{period}}',
   E'Your {{title}} for {{period}} is ready.\n\n{{summary}}\n\nFiles: {{files}}\nOpen it in ENZI Back Office: {{link}}',
   '["title","period","summary","files","link"]', 'transactional', 'approved')
ON CONFLICT (code, channel, locale) DO NOTHING;

-- ---------- permissions (§11.3 "Dashboards and report packs") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:ctl.dashboard.view'), 'ctl.dashboard.view', 'View the morning dashboard (scoped)', false),
  (public.enzi_seed_uuid('perm:ctl.kpi.view'), 'ctl.kpi.view', 'View KPI definitions', false),
  (public.enzi_seed_uuid('perm:ctl.kpi.manage'), 'ctl.kpi.manage', 'Propose new KPI definition versions', false),
  (public.enzi_seed_uuid('perm:ctl.kpi.approve'), 'ctl.kpi.approve', 'Approve KPI definitions (OD-39)', false),
  (public.enzi_seed_uuid('perm:ctl.pack.sales.view'), 'ctl.pack.sales.view', 'View the daily sales summary pack', false),
  (public.enzi_seed_uuid('perm:ctl.pack.stock.view'), 'ctl.pack.stock.view', 'View the weekly stock health pack', false),
  (public.enzi_seed_uuid('perm:ctl.pack.supplier.view'), 'ctl.pack.supplier.view', 'View the weekly supplier performance pack', false),
  (public.enzi_seed_uuid('perm:ctl.pack.pnl.view'), 'ctl.pack.pnl.view', 'View the monthly P&L pack', false),
  (public.enzi_seed_uuid('perm:ctl.pack.export'), 'ctl.pack.export', 'Download report pack files', false),
  (public.enzi_seed_uuid('perm:ctl.report.run'), 'ctl.report.run', 'Run a report pack now and re-send it', false),
  (public.enzi_seed_uuid('perm:ctl.schedule.manage'), 'ctl.schedule.manage', 'Maintain report schedules and recipients', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant(code, ARRAY['ctl.dashboard.view','ctl.kpi.view']) FROM iam.role WHERE code IN
  ('FOUNDER','LEADERSHIP_VIEWER','MERCHANDISER','QC_INSPECTOR','QC_MANAGER','LOGISTICS_COORDINATOR','STORE_MANAGER',
   'STORE_STAFF','ECOM_OPS','CS_AGENT','CRM_MANAGER','AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant(code, ARRAY['ctl.kpi.view']) FROM iam.role WHERE code IN
  ('IT_ADMIN','HO_INVENTORY_CONTROLLER','SOURCING_MANAGER','SOURCING_LEAD');
SELECT public.enzi_grant(code, ARRAY['ctl.pack.sales.view']) FROM iam.role WHERE code IN
  ('FOUNDER','LEADERSHIP_VIEWER','MERCHANDISER','ECOM_OPS','CS_AGENT','CRM_MANAGER','AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant(code, ARRAY['ctl.pack.stock.view']) FROM iam.role WHERE code IN
  ('FOUNDER','LEADERSHIP_VIEWER','MERCHANDISER','HO_INVENTORY_CONTROLLER');
SELECT public.enzi_grant(code, ARRAY['ctl.pack.supplier.view']) FROM iam.role WHERE code IN
  ('FOUNDER','LEADERSHIP_VIEWER','MERCHANDISER','SOURCING_MANAGER','SOURCING_LEAD','QC_MANAGER','LOGISTICS_COORDINATOR');
SELECT public.enzi_grant(code, ARRAY['ctl.pack.pnl.view']) FROM iam.role WHERE code IN
  ('FOUNDER','LEADERSHIP_VIEWER','AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant(code, ARRAY['ctl.pack.export']) FROM iam.role WHERE code IN ('FOUNDER','AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant('FOUNDER', ARRAY['ctl.kpi.manage','ctl.kpi.approve','ctl.report.run']);
SELECT public.enzi_grant('IT_ADMIN', ARRAY['ctl.kpi.manage','ctl.report.run','ctl.schedule.manage']);
