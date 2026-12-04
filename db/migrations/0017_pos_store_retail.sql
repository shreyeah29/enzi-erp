-- 0017 POS: Store Retail / ENZI Store backend (spec §4.11, §5.14, §6.7 W7, §6.10, §6.13, §10).
-- Registers bound to enrolled devices, sessions with an opening float and a blind count per tender at close, sales,
-- returns and exchanges (one document, `sale_type`), split tenders and receipts. Online only: no offline queue exists.
-- There is deliberately NO discount, price-override or manual-price column anywhere in this schema (AC-27, DQ 8.3):
-- the unit price is always the price list price in force, copied from PIM by the server.

CREATE SCHEMA IF NOT EXISTS pos;

CREATE SEQUENCE IF NOT EXISTS pos.session_seq START 1;
CREATE SEQUENCE IF NOT EXISTS pos.sale_seq START 1;

-- ---------- registers (§5.14.2) ----------
CREATE TABLE IF NOT EXISTS pos.register (
  id uuid PRIMARY KEY,
  location_id uuid NOT NULL REFERENCES org.location(id),
  code varchar(10) NOT NULL,
  name varchar(60),
  device_id uuid NOT NULL REFERENCES iam.device(id),       -- the till PC (§10.2)
  card_terminal_ref varchar(60),                            -- provider terminal id (OD-23)
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (location_id, code)
);

-- ---------- sessions (§6.13) ----------
CREATE TABLE IF NOT EXISTS pos.session (
  id uuid PRIMARY KEY,
  session_no varchar(20) NOT NULL UNIQUE,
  register_id uuid NOT NULL REFERENCES pos.register(id),
  location_id uuid NOT NULL REFERENCES org.location(id),
  business_date date NOT NULL,
  opened_by uuid NOT NULL REFERENCES iam."user"(id),
  opened_at timestamptz NOT NULL DEFAULT now(),
  opening_float numeric(18,4) NOT NULL CHECK (opening_float >= 0),
  closing_started_by uuid REFERENCES iam."user"(id),
  closing_started_at timestamptz,
  counts_submitted_by uuid REFERENCES iam."user"(id),
  counts_submitted_at timestamptz,
  closed_by uuid REFERENCES iam."user"(id),
  closed_at timestamptz,
  total_difference numeric(18,4),
  exception_id uuid,                                        -- ctl.exception raised for a cash difference (AC-29)
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closing','closed','reconciled')),
  reconciled_by uuid REFERENCES iam."user"(id),
  reconciled_at timestamptz,
  reconcile_note text,
  bank_deposit_ref varchar(60),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
-- One open (or closing) session per register [REF GIN-RET-ZWG-101].
CREATE UNIQUE INDEX IF NOT EXISTS session_one_open_uq ON pos.session (register_id) WHERE status IN ('open','closing');
CREATE INDEX IF NOT EXISTS session_location_idx ON pos.session (location_id, business_date);
CREATE INDEX IF NOT EXISTS session_status_idx ON pos.session (status);

CREATE TABLE IF NOT EXISTS pos.session_tender_count (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES pos.session(id),
  tender_type text NOT NULL CHECK (tender_type IN ('cash','card','upi','store_credit','points')),
  expected_amount numeric(18,4) NOT NULL,                   -- system-computed, hidden until the count is submitted
  counted_amount numeric(18,4) NOT NULL,                    -- entered blind (store credit / points: system-only)
  difference numeric(18,4) GENERATED ALWAYS AS (counted_amount - expected_amount) STORED,
  denominations jsonb,                                      -- cash by denomination {"500": 3, ...}
  reason_code_id uuid REFERENCES org.reason_code(id),       -- NN at close when difference <> 0
  note text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (session_id, tender_type)
);

-- ---------- sales, returns and exchanges (§5.14.2) ----------
CREATE TABLE IF NOT EXISTS pos.sale (
  id uuid PRIMARY KEY,
  sale_no varchar(24) NOT NULL UNIQUE,                      -- internal; also the receipt barcode
  session_id uuid NOT NULL REFERENCES pos.session(id),
  register_id uuid NOT NULL REFERENCES pos.register(id),
  location_id uuid NOT NULL REFERENCES org.location(id),
  business_date date NOT NULL,
  sale_type text NOT NULL DEFAULT 'sale' CHECK (sale_type IN ('sale','return','exchange')),
  original_sale_id uuid REFERENCES pos.sale(id),            -- the sale a return / exchange is against
  customer_id uuid REFERENCES crm.customer(id),
  is_member_priced boolean NOT NULL DEFAULT false,
  gross_amount numeric(18,4) NOT NULL DEFAULT 0,            -- Σ line_net (signed)
  tax_amount numeric(18,4) NOT NULL DEFAULT 0,
  rounding_amount numeric(18,4) NOT NULL DEFAULT 0,         -- cash rounding only
  net_amount numeric(18,4) NOT NULL DEFAULT 0,              -- gross + rounding
  return_credit_amount numeric(18,4) NOT NULL DEFAULT 0,    -- value of accepted returned lines net of the points share
  points_restore integer NOT NULL DEFAULT 0,                -- redeemed points to restore for returned lines
  payable_amount numeric(18,4) NOT NULL DEFAULT 0,          -- what the tenders must cover
  refund_amount numeric(18,4) NOT NULL DEFAULT 0,           -- refund to store credit (RTN issues it, DQ 9.6)
  points_eligible_amount numeric(18,4) NOT NULL DEFAULT 0,  -- paid by cash / card / UPI (CRM earn base)
  invoice_no varchar(16),                                   -- gap-free GST invoice no (POS_INVOICE series)
  credit_note_no varchar(16),                               -- gap-free GST credit note no (POS_CREDIT_NOTE series)
  invoice_cancelled_at timestamptz,
  tax_document_id uuid,                                     -- FIN tax document, once FIN tax documents exist
  status text NOT NULL DEFAULT 'cart' CHECK (status IN ('cart','completed','voided','abandoned')),
  client_timestamp timestamptz,                             -- the till's clock at completion (§10.3 online check)
  completed_by uuid REFERENCES iam."user"(id),
  completed_at timestamptz,
  void_reason text,
  void_requested_by uuid REFERENCES iam."user"(id),
  void_approval_id uuid,
  voided_by uuid REFERENCES iam."user"(id),
  voided_at timestamptz,
  receipt_channel text CHECK (receipt_channel IN ('print','whatsapp','email')),
  reprint_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (sale_type = 'sale' OR original_sale_id IS NOT NULL),
  CHECK (sale_type = 'sale' OR customer_id IS NOT NULL OR status <> 'completed'),
  CHECK (status <> 'completed' OR sale_type <> 'sale' OR net_amount >= 0)
);
CREATE INDEX IF NOT EXISTS sale_session_idx ON pos.sale (session_id, status);
CREATE INDEX IF NOT EXISTS sale_customer_idx ON pos.sale (customer_id);
CREATE INDEX IF NOT EXISTS sale_invoice_idx ON pos.sale (invoice_no);
CREATE INDEX IF NOT EXISTS sale_original_idx ON pos.sale (original_sale_id);

CREATE TABLE IF NOT EXISTS pos.sale_line (
  id uuid PRIMARY KEY,
  sale_id uuid NOT NULL REFERENCES pos.sale(id),
  line_no integer NOT NULL,
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  qty integer NOT NULL CHECK (qty <> 0),                    -- +sale / −return
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0), -- from the price list; no override column exists (DQ 8.3)
  mrp numeric(18,4),
  price_list_code varchar(20),
  price_list_item_id uuid,
  hsn_code varchar(10),
  tax_rate_pct numeric(7,4) NOT NULL DEFAULT 0,
  cess_pct numeric(7,4) NOT NULL DEFAULT 0,
  taxable_amount numeric(18,4) NOT NULL DEFAULT 0,
  tax_amount numeric(18,4) NOT NULL DEFAULT 0,
  line_net numeric(18,4) NOT NULL DEFAULT 0,
  points_allocated_value numeric(18,4) NOT NULL DEFAULT 0,  -- pro-rata share of the points tender (DQ 13.7)
  return_of_sale_line_id uuid REFERENCES pos.sale_line(id),
  return_reason_code_id uuid REFERENCES org.reason_code(id),
  return_note text,
  inspection_outcome text CHECK (inspection_outcome IN ('resaleable','damaged','rejected')),
  stock_movement_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (sale_id, line_no),
  CHECK ((qty < 0) = (return_of_sale_line_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS sale_line_return_idx ON pos.sale_line (return_of_sale_line_id);

CREATE TABLE IF NOT EXISTS pos.sale_payment (
  id uuid PRIMARY KEY,
  sale_id uuid NOT NULL REFERENCES pos.sale(id),
  tender_type text NOT NULL CHECK (tender_type IN ('cash','card','upi','store_credit','points')),
  amount numeric(18,4) NOT NULL CHECK (amount > 0),         -- applied to the bill
  tendered_amount numeric(18,4),                            -- cash handed over
  change_amount numeric(18,4) NOT NULL DEFAULT 0,
  terminal_txn_ref varchar(80),                             -- card / UPI reference (UTR)
  card_last4 char(4),                                       -- no PAN is ever stored
  card_scheme varchar(20),
  points integer CHECK (points > 0),
  otp_challenge_id uuid,
  store_credit_entry_id uuid,
  points_ledger_id uuid,
  status text NOT NULL CHECK (status IN ('pending','approved','declined','voided')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (tender_type <> 'points' OR (points IS NOT NULL AND otp_challenge_id IS NOT NULL)),
  CHECK (card_last4 IS NULL OR card_last4 ~ '^[0-9]{4}$')
);
CREATE INDEX IF NOT EXISTS sale_payment_sale_idx ON pos.sale_payment (sale_id);

-- ---------- reason codes for session differences (§6.13 step 4) ----------
INSERT INTO org.reason_code (id, domain, code, description, requires_note) VALUES
  (public.enzi_seed_uuid('rc:cash_difference:SHORT'), 'cash_difference', 'SHORT', 'Cash short', true),
  (public.enzi_seed_uuid('rc:cash_difference:EXCESS'), 'cash_difference', 'EXCESS', 'Cash excess', true),
  (public.enzi_seed_uuid('rc:cash_difference:TERMINAL'), 'cash_difference', 'TERMINAL', 'Card / UPI batch mismatch', true)
ON CONFLICT (domain, code) DO NOTHING;

-- ---------- void of a completed sale: Store Manager approval (§6.7 Void, §10.10) ----------
INSERT INTO wf.approval_policy (id, code, doc_type, description, condition_json, priority, active) VALUES
  (public.enzi_seed_uuid('pol:POS_SALE_VOID'), 'POS_SALE_VOID', 'POS_SALE', 'Void a completed POS sale in the open session', '{}', 100, true)
ON CONFLICT (code) DO NOTHING;
INSERT INTO wf.approval_policy_step (id, policy_id, step_no, approver_role_id, timeout_hours)
SELECT public.enzi_seed_uuid('step:POS_SALE_VOID:1'), p.id, 1, r.id, 4
FROM wf.approval_policy p JOIN iam.role r ON r.code = 'STORE_MANAGER' WHERE p.code = 'POS_SALE_VOID'
ON CONFLICT (policy_id, step_no) DO NOTHING;

-- ---------- digital receipt copy (§10.9, DQ 8.6): transactional ----------
INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status) VALUES
  (public.enzi_seed_uuid('tpl:POS_RECEIPT:whatsapp'), 'POS_RECEIPT', 'whatsapp', NULL,
   'Thank you for shopping at ENZI {{store}}. {{docType}} {{docNo}} dated {{date}}, amount ₹{{amount}}. Receipt: {{saleNo}}.',
   '["store","docType","docNo","date","amount","saleNo"]', 'transactional', 'approved'),
  (public.enzi_seed_uuid('tpl:POS_RECEIPT:email'), 'POS_RECEIPT', 'email', 'Your ENZI receipt {{docNo}}',
   'Thank you for shopping at ENZI {{store}}. {{docType}} {{docNo}} dated {{date}}, amount ₹{{amount}}. Receipt: {{saleNo}}.',
   '["store","docType","docNo","date","amount","saleNo"]', 'transactional', 'approved')
ON CONFLICT (code, channel, locale) DO NOTHING;

-- ---------- permissions and grants (§10.10) ----------
-- Note: there is no discount or price-override permission. The capability does not exist (AC-27).
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:pos.register.view'), 'pos.register.view', 'View POS registers', false),
  (public.enzi_seed_uuid('perm:pos.register.manage'), 'pos.register.manage', 'Create registers and bind them to enrolled devices', false),
  (public.enzi_seed_uuid('perm:pos.session.view'), 'pos.session.view', 'View POS sessions and their differences', false),
  (public.enzi_seed_uuid('perm:pos.session.open'), 'pos.session.open', 'Open a POS session with a float', false),
  (public.enzi_seed_uuid('perm:pos.session.close'), 'pos.session.close', 'Close a POS session with a blind count', false),
  (public.enzi_seed_uuid('perm:pos.session.reconcile'), 'pos.session.reconcile', 'Reconcile closed POS sessions (HO Finance)', true),
  (public.enzi_seed_uuid('perm:pos.sale.view'), 'pos.sale.view', 'View POS sales and receipts', false),
  (public.enzi_seed_uuid('perm:pos.sale.create'), 'pos.sale.create', 'Sell: build carts, take tenders, complete sales', false),
  (public.enzi_seed_uuid('perm:pos.sale.void'), 'pos.sale.void', 'Request the void of a completed sale (Store Manager approves)', false),
  (public.enzi_seed_uuid('perm:pos.receipt.reprint'), 'pos.receipt.reprint', 'Reprint or resend a receipt (audited)', false),
  (public.enzi_seed_uuid('perm:pos.return.create'), 'pos.return.create', 'Store returns and exchanges', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant(code, ARRAY['pos.register.view','pos.session.view','pos.session.open','pos.session.close',
  'pos.sale.view','pos.sale.create','pos.sale.void','pos.receipt.reprint','pos.return.create'])
FROM iam.role WHERE code IN ('STORE_MANAGER','STORE_STAFF');
SELECT public.enzi_grant(code, ARRAY['pos.register.view','pos.session.view','pos.sale.view'])
FROM iam.role WHERE code IN ('FOUNDER','LEADERSHIP_VIEWER','FINANCE_CONTROLLER','AP_ACCOUNTANT');
SELECT public.enzi_grant(code, ARRAY['pos.session.reconcile']) FROM iam.role WHERE code IN ('FINANCE_CONTROLLER','AP_ACCOUNTANT');
SELECT public.enzi_grant('IT_ADMIN', ARRAY['pos.register.view','pos.register.manage']);
SELECT public.enzi_grant('CS_AGENT', ARRAY['pos.sale.view']);
