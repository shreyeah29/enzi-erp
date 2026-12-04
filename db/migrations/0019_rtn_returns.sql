-- 0019 RTN: Returns, Exchanges & Store Credit (spec §4.13, §5.16, §6.9 W9 online, §6.10 W9 store, §8.2 RTN row, §8.4).
-- One return process for both channels: store returns are captured at the POS counter (POS emits
-- `pos.return.completed`) and recorded here; online returns are requested from the customer account, picked up in
-- reverse, received at the warehouse (WMS `customer_return` receipt) and inspected there. Refunds go to store credit
-- only, with no fee [OWN DQ 9.5, 9.6]; an online exchange replacement ships only after the return is received and
-- inspected [OWN DQ 9.7].

CREATE SEQUENCE IF NOT EXISTS rtn.return_seq;

-- Settings (OD-41 return window and condition, OD-42 store-credit validity).
CREATE TABLE IF NOT EXISTS rtn.setting (
  key varchar(60) PRIMARY KEY,
  value jsonb NOT NULL,
  description varchar(200),
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid
);
INSERT INTO rtn.setting (key, value, description) VALUES
  ('return_window_days', '15', 'Online return window in days after delivery (OD-41 default)'),
  ('require_unworn_with_tags', 'true', 'Returns must be unworn with tags attached (OD-41 default)'),
  ('store_credit_validity_days', 'null', 'Store credit validity in days; null = no expiry (OD-42 default)')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS rtn.return_request (
  id uuid PRIMARY KEY,
  return_no varchar(30) NOT NULL UNIQUE,
  channel text NOT NULL CHECK (channel IN ('store','online')),
  customer_id uuid NOT NULL REFERENCES crm.customer(id),
  original_type text NOT NULL CHECK (original_type IN ('pos_sale','online_order')),
  original_id uuid NOT NULL,
  original_ref varchar(40),
  -- Store returns processed at the POS (the POS return / exchange document).
  pos_sale_id uuid,
  -- Where the goods come back: the store (store returns) or the receiving warehouse (online returns).
  location_id uuid REFERENCES org.location(id),
  pickup_method text CHECK (pickup_method IN ('courier','self_ship')),
  pickup_awb varchar(60),
  pickup_courier varchar(40),
  pickup_status text CHECK (pickup_status IN ('booked','picked_up','in_transit','delivered')),
  receipt_id uuid,
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','approved','awaiting_item','received','inspected','completed','rejected','cancelled')),
  -- Why the request needs E-commerce Ops approval (outside window or condition, OD-41); empty = within policy.
  policy_breaches jsonb NOT NULL DEFAULT '[]',
  approved_by uuid,
  approved_at timestamptz,
  rejection_note varchar(2000),
  unworn_with_tags boolean,
  -- [OWN DQ 9.5] No fee, ever.
  fee_amount numeric(18,4) NOT NULL DEFAULT 0 CHECK (fee_amount = 0),
  credit_amount numeric(18,4) NOT NULL DEFAULT 0 CHECK (credit_amount >= 0),
  -- [OWN DQ 9.6] Refund only as store credit.
  refund_method text NOT NULL DEFAULT 'store_credit' CHECK (refund_method = 'store_credit'),
  store_credit_entry_id uuid,
  credit_note_no varchar(40),
  customer_note varchar(2000),
  requested_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz,
  inspected_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS return_request_customer_idx ON rtn.return_request (customer_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS return_request_original_idx ON rtn.return_request (original_type, original_id);
CREATE INDEX IF NOT EXISTS return_request_status_idx ON rtn.return_request (status);
CREATE UNIQUE INDEX IF NOT EXISTS return_request_pos_sale_uq ON rtn.return_request (pos_sale_id) WHERE pos_sale_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS rtn.return_line (
  id uuid PRIMARY KEY,
  return_id uuid NOT NULL REFERENCES rtn.return_request(id),
  line_no integer NOT NULL,
  original_line_id uuid,
  -- The document the loyalty earn was booked on (pos.sale / om.fulfilment), for points reversal (DQ 13.7).
  earn_source_type varchar(40),
  earn_source_id uuid,
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  qty integer NOT NULL CHECK (qty > 0),
  qty_received integer NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  reason_code_id uuid REFERENCES org.reason_code(id),
  -- Net paid per returned unit (tax-inclusive) and its GST, from the original line.
  unit_net numeric(18,4) NOT NULL DEFAULT 0,
  tax_amount numeric(18,4) NOT NULL DEFAULT 0,
  inspection_outcome text CHECK (inspection_outcome IN ('resaleable','damaged','rejected')),
  inspected_by uuid,
  inspected_at timestamptz,
  inspection_note varchar(1000),
  credit_amount numeric(18,4) NOT NULL DEFAULT 0 CHECK (credit_amount >= 0),
  points_reversed integer NOT NULL DEFAULT 0,
  points_restored integer NOT NULL DEFAULT 0,
  -- Online exchange: the size wanted instead (same style colour, same price).
  replacement_sku_id uuid REFERENCES pim.sku(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (return_id, line_no)
);
CREATE INDEX IF NOT EXISTS return_line_original_idx ON rtn.return_line (original_line_id);

CREATE TABLE IF NOT EXISTS rtn.exchange (
  id uuid PRIMARY KEY,
  return_id uuid NOT NULL UNIQUE REFERENCES rtn.return_request(id),
  replacement_type text NOT NULL CHECK (replacement_type IN ('pos_sale','online_order')),
  replacement_id uuid NOT NULL,
  replacement_ref varchar(40),
  -- [OWN DQ 9.7] true for online: the replacement waits for the return to be received and inspected.
  hold_until_return_received boolean NOT NULL,
  status text NOT NULL DEFAULT 'on_hold' CHECK (status IN ('on_hold','released','cancelled','completed')),
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS rtn.store_credit_account (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL UNIQUE REFERENCES crm.customer(id),
  -- Projection of Σ entry amounts, kept in the same transaction as each entry.
  balance numeric(18,4) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  currency char(3) NOT NULL DEFAULT 'INR' REFERENCES org.currency(code),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

-- Append-only ledger: balance = Σ amount.
CREATE TABLE IF NOT EXISTS rtn.store_credit_entry (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES rtn.store_credit_account(id),
  entry_type text NOT NULL CHECK (entry_type IN ('issue','redeem','expire','reverse','manual_adjust')),
  amount numeric(18,4) NOT NULL CHECK (amount <> 0),
  source_type varchar(40) NOT NULL,
  source_id uuid NOT NULL,
  reversal_of_entry_id uuid REFERENCES rtn.store_credit_entry(id),
  expires_on date,
  balance_after numeric(18,4) NOT NULL,
  note varchar(500),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  CHECK (entry_type <> 'issue' OR amount > 0),
  CHECK (entry_type NOT IN ('redeem','expire') OR amount < 0)
);
CREATE INDEX IF NOT EXISTS store_credit_entry_account_idx ON rtn.store_credit_entry (account_id, created_at);
-- Issues are idempotent per source document (return, OMS cancellation, exchange difference).
CREATE UNIQUE INDEX IF NOT EXISTS store_credit_issue_uq ON rtn.store_credit_entry (account_id, source_type, source_id)
  WHERE entry_type = 'issue';
-- A redeem is put back at most once.
CREATE UNIQUE INDEX IF NOT EXISTS store_credit_reverse_uq ON rtn.store_credit_entry (reversal_of_entry_id)
  WHERE reversal_of_entry_id IS NOT NULL;

-- Customer messages: refund issued as store credit (store returns have no order; online returns reuse the OMS
-- "return received" / "refund issued" order messages of AC-38).
INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status)
SELECT public.enzi_seed_uuid('tpl:' || t.code || ':' || c.ch), t.code, c.ch,
       CASE WHEN c.ch = 'email' THEN t.subj END, t.body, t.vars::jsonb, 'transactional', 'approved'
FROM (VALUES
  ('RTN_STORE_CREDIT_ISSUED', 'ENZI store credit issued for return {{returnNo}}',
   'Hi {{name}}, INR {{amount}} was added to your ENZI store credit for return {{returnNo}}. Balance: INR {{balance}}.',
   '["name","returnNo","amount","balance"]'),
  ('RTN_RETURN_REJECTED', 'Your ENZI return {{returnNo}}',
   'Hi {{name}}, the items of return {{returnNo}} did not pass our inspection and will be sent back to you. Our team will contact you.',
   '["name","returnNo"]')
) AS t(code, subj, body, vars)
CROSS JOIN (VALUES ('whatsapp'), ('email')) AS c(ch)
ON CONFLICT (code, channel, locale) DO NOTHING;

-- Permissions (§4.13 f). There is no separate "Warehouse Returns Operator" role in the seed: the warehouse roles
-- inspect online returns [ASM].
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:rtn.return.view'), 'rtn.return.view', 'View returns and exchanges', false),
  (public.enzi_seed_uuid('perm:rtn.return.create'), 'rtn.return.create', 'Create return requests on behalf of a customer', false),
  (public.enzi_seed_uuid('perm:rtn.return.approve'), 'rtn.return.approve', 'Approve or reject online return requests outside the policy', false),
  (public.enzi_seed_uuid('perm:rtn.return.receive'), 'rtn.return.receive', 'Record pickup and receipt of online returns', false),
  (public.enzi_seed_uuid('perm:rtn.return.inspect'), 'rtn.return.inspect', 'Inspect online returns at the warehouse and complete them', false),
  (public.enzi_seed_uuid('perm:rtn.store_credit.view'), 'rtn.store_credit.view', 'View a customer''s store credit', false),
  (public.enzi_seed_uuid('perm:rtn.setting.manage'), 'rtn.setting.manage', 'Maintain return window and store-credit validity', false),
  (public.enzi_seed_uuid('perm:rtn.report.view'), 'rtn.report.view', 'Return reports and store-credit liability', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant('ECOM_OPS', ARRAY['rtn.return.view','rtn.return.create','rtn.return.approve','rtn.return.receive',
  'rtn.store_credit.view','rtn.setting.manage','rtn.report.view']);
SELECT public.enzi_grant('CS_AGENT', ARRAY['rtn.return.view','rtn.return.create','rtn.store_credit.view']);
SELECT public.enzi_grant('WAREHOUSE_OPERATOR', ARRAY['rtn.return.view','rtn.return.receive','rtn.return.inspect']);
SELECT public.enzi_grant('WAREHOUSE_SUPERVISOR', ARRAY['rtn.return.view','rtn.return.receive','rtn.return.inspect','rtn.report.view']);
SELECT public.enzi_grant('STORE_STAFF', ARRAY['rtn.return.view','rtn.store_credit.view']);
SELECT public.enzi_grant('STORE_MANAGER', ARRAY['rtn.return.view','rtn.store_credit.view','rtn.report.view']);
SELECT public.enzi_grant('FINANCE_CONTROLLER', ARRAY['rtn.return.view','rtn.store_credit.view','rtn.report.view']);
SELECT public.enzi_grant(code, ARRAY['rtn.return.view','rtn.report.view']) FROM iam.role
  WHERE code IN ('FOUNDER','LEADERSHIP_VIEWER');
