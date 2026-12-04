-- 0018 OMS: online commerce and orders (spec §4.12, §5.15, §6.8 W8, §9 I1/I3).

CREATE TABLE IF NOT EXISTS om.setting (
  key varchar(60) PRIMARY KEY,
  value jsonb NOT NULL,
  description varchar(200),
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid
);
INSERT INTO om.setting (key, value, description) VALUES
  ('refund_method', '"store_credit"', 'Refund for online prepaid cancellations: store_credit (OD-09 default) or original_method'),
  ('payment_timeout_minutes', '30', 'An unpaid order expires after this many minutes (§6.8 [ASM])'),
  ('cart_ttl_hours', '72', 'Cart lifetime; a cart is not a reservation [ASM]'),
  ('max_delivery_attempts', '3', 'Failed attempts before return to origin (DQ 9.9)'),
  ('return_window_days', '15', 'Return window after delivery before an order closes (OD-41 default)')
ON CONFLICT (key) DO NOTHING;

-- OD-21 default: free shipping; a charge table is supported (the lowest matching band applies).
CREATE TABLE IF NOT EXISTS om.shipping_charge_rule (
  id uuid PRIMARY KEY,
  order_value_below numeric(18,4) NOT NULL CHECK (order_value_below > 0),
  charge numeric(18,4) NOT NULL CHECK (charge >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS om.cart (
  id uuid PRIMARY KEY,
  cart_token varchar(64) NOT NULL UNIQUE,
  customer_id uuid REFERENCES crm.customer(id),
  phone varchar(20),                      -- PII
  lines jsonb NOT NULL DEFAULT '[]',      -- [{skuId, qty}]
  expires_at timestamptz NOT NULL,        -- not a reservation [OWN DQ 7.3]
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','checked_out','expired')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE SEQUENCE IF NOT EXISTS om.order_seq START 1;
CREATE SEQUENCE IF NOT EXISTS om.fulfilment_seq START 1;

CREATE TABLE IF NOT EXISTS om.online_order (
  id uuid PRIMARY KEY,
  order_no varchar(30) NOT NULL UNIQUE,
  customer_id uuid NOT NULL REFERENCES crm.customer(id),
  cart_id uuid REFERENCES om.cart(id),
  is_guest_checkout boolean NOT NULL DEFAULT false,
  contact_phone varchar(20) NOT NULL,     -- PII
  contact_email varchar(200),             -- PII
  ship_to_name varchar(120) NOT NULL,     -- PII snapshot
  ship_to_line1 varchar(200) NOT NULL,
  ship_to_line2 varchar(200),
  ship_to_city varchar(100) NOT NULL,
  ship_to_state_code char(2) NOT NULL,
  ship_to_postal_code varchar(12) NOT NULL,
  ship_to_country_code char(2) NOT NULL DEFAULT 'IN',
  place_of_supply_state char(2) NOT NULL,
  is_member_priced boolean NOT NULL DEFAULT false,
  currency char(3) NOT NULL DEFAULT 'INR' REFERENCES org.currency(code),
  items_total numeric(18,4) NOT NULL,
  shipping_charge numeric(18,4) NOT NULL DEFAULT 0,
  tax_total numeric(18,4) NOT NULL DEFAULT 0,
  order_total numeric(18,4) NOT NULL,
  refunded_total numeric(18,4) NOT NULL DEFAULT 0,
  payment_status text NOT NULL DEFAULT 'pending'
    CHECK (payment_status IN ('pending','paid','partially_refunded','refunded','failed')),
  status text NOT NULL DEFAULT 'pending_payment'
    CHECK (status IN ('pending_payment','payment_failed','confirmed','partially_shipped','shipped','delivered',
                      'partially_cancelled','cancelled','closed')),
  placed_at timestamptz NOT NULL DEFAULT now(),
  payment_due_at timestamptz NOT NULL,
  paid_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (order_total = items_total + shipping_charge)
);
CREATE INDEX IF NOT EXISTS online_order_customer_idx ON om.online_order (customer_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS online_order_status_idx ON om.online_order (status);

CREATE TABLE IF NOT EXISTS om.order_line (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES om.online_order(id),
  line_no integer NOT NULL,
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  style_colour_id uuid NOT NULL REFERENCES pim.style_colour(id),
  qty integer NOT NULL CHECK (qty > 0),
  unit_price numeric(18,4) NOT NULL,
  mrp numeric(18,4),
  tax_rate_pct numeric(7,4) NOT NULL DEFAULT 0,
  tax_amount numeric(18,4) NOT NULL DEFAULT 0,
  line_total numeric(18,4) NOT NULL,
  price_list_item_id uuid REFERENCES pim.price_list_item(id),
  fulfilment_location_id uuid REFERENCES org.location(id),
  reservation_id uuid,                    -- inv.reservation (owned by INV)
  status text NOT NULL DEFAULT 'pending_payment'
    CHECK (status IN ('pending_payment','confirmed','allocated','picked','packed','shipped','delivered','cancelled','returned')),
  points_allocated_value numeric(18,4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (order_id, line_no)
);

CREATE TABLE IF NOT EXISTS om.order_line_change (
  id uuid PRIMARY KEY,
  order_line_id uuid NOT NULL REFERENCES om.order_line(id),
  change_type text NOT NULL CHECK (change_type IN ('size_change','cancel')),
  from_sku_id uuid REFERENCES pim.sku(id),
  to_sku_id uuid REFERENCES pim.sku(id),
  requested_by_customer boolean NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  by_user_id uuid REFERENCES iam."user"(id)
);

CREATE TABLE IF NOT EXISTS om.payment_intent (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES om.online_order(id),
  gateway varchar(40) NOT NULL,           -- OD-22
  gateway_order_ref varchar(80) NOT NULL UNIQUE,
  amount numeric(18,4) NOT NULL CHECK (amount > 0),
  method text NOT NULL CHECK (method IN ('upi','card','netbanking','wallet')),  -- prepaid only: no COD (AC-39)
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created','authorized','captured','failed','refunded')),
  captured_at timestamptz,
  gateway_payment_ref varchar(80) UNIQUE,
  failure_reason varchar(300),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS om.fulfilment (
  id uuid PRIMARY KEY,
  fulfilment_no varchar(30) NOT NULL UNIQUE,
  order_id uuid NOT NULL REFERENCES om.online_order(id),
  location_id uuid NOT NULL REFERENCES org.location(id),
  pick_list_id uuid,                      -- wms.pick_list (owned by WMS)
  courier_supplier_id uuid REFERENCES src.supplier(id),
  courier_code varchar(40),
  awb_no varchar(60) UNIQUE,
  tracking_url varchar(300),
  tax_document_id uuid,                   -- FIN tax invoice at dispatch (OD-30)
  attempt_count smallint NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 3),
  rto_receipt_id uuid,                    -- wms.inbound_receipt
  status text NOT NULL DEFAULT 'created'
    CHECK (status IN ('created','picking','packed','handed_over','in_transit','out_for_delivery','delivered',
                      'delivery_failed','rto_initiated','rto_received','cancelled')),
  shipped_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS fulfilment_order_idx ON om.fulfilment (order_id);

CREATE TABLE IF NOT EXISTS om.fulfilment_line (
  id uuid PRIMARY KEY,
  fulfilment_id uuid NOT NULL REFERENCES om.fulfilment(id),
  order_line_id uuid NOT NULL REFERENCES om.order_line(id),
  qty integer NOT NULL CHECK (qty > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  UNIQUE (fulfilment_id, order_line_id)
);

CREATE TABLE IF NOT EXISTS om.delivery_attempt (
  id uuid PRIMARY KEY,
  fulfilment_id uuid NOT NULL REFERENCES om.fulfilment(id),
  attempt_no smallint NOT NULL CHECK (attempt_no BETWEEN 1 AND 3),
  attempted_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('delivered','failed')),
  failure_reason varchar(200),
  courier_event_id varchar(120),
  UNIQUE (fulfilment_id, attempt_no)
);

CREATE TABLE IF NOT EXISTS om.cancellation (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES om.online_order(id),
  order_line_ids uuid[] NOT NULL,
  reason_code_id uuid NOT NULL REFERENCES org.reason_code(id),
  note varchar(500),
  initiated_by text NOT NULL CHECK (initiated_by IN ('customer','ops','system_stock_unavailable','system_rto')),
  refund_method text CHECK (refund_method IN ('store_credit','original_method')),
  refund_amount numeric(18,4) NOT NULL DEFAULT 0,
  refund_status text NOT NULL DEFAULT 'none' CHECK (refund_status IN ('none','pending','issued','failed')),
  store_credit_entry_id uuid,             -- rtn store-credit entry (RTN posts it on om.order_line.cancelled)
  gateway_refund_ref varchar(80),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS cancellation_order_idx ON om.cancellation (order_id);

-- ---------- reference data ----------
INSERT INTO org.reason_code (id, domain, code, description, requires_note) VALUES
  (public.enzi_seed_uuid('rc:cancellation:CUSTOMER'), 'cancellation', 'CUSTOMER', 'Cancelled by the customer', false),
  (public.enzi_seed_uuid('rc:cancellation:STOCK_UNAVAIL'), 'cancellation', 'STOCK_UNAVAIL', 'Stock unavailable at payment', false),
  (public.enzi_seed_uuid('rc:cancellation:OPS'), 'cancellation', 'OPS', 'Cancelled by e-commerce operations', true),
  (public.enzi_seed_uuid('rc:cancellation:PAY_TIMEOUT'), 'cancellation', 'PAY_TIMEOUT', 'Payment captured after the order could not be revived', false),
  (public.enzi_seed_uuid('rc:cancellation:RTO'), 'cancellation', 'RTO', 'Returned to origin after failed delivery', false)
ON CONFLICT (domain, code) DO NOTHING;

-- ---------- permissions (§4.12 (f), §11) ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:oms.order.view'), 'oms.order.view', 'View online orders and fulfilments', false),
  (public.enzi_seed_uuid('perm:oms.order.manage'), 'oms.order.manage', 'Manage online orders: cancel lines on behalf of a customer', false),
  (public.enzi_seed_uuid('perm:oms.fulfilment.manage'), 'oms.fulfilment.manage', 'Create fulfilments, book couriers, record delivery events and RTO', false),
  (public.enzi_seed_uuid('perm:oms.setting.manage'), 'oms.setting.manage', 'Maintain OMS settings and shipping charges', false),
  (public.enzi_seed_uuid('perm:oms.report.view'), 'oms.report.view', 'Online order reports', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant('ECOM_OPS', ARRAY['oms.order.view','oms.order.manage','oms.fulfilment.manage','oms.setting.manage','oms.report.view']);
SELECT public.enzi_grant('CS_AGENT', ARRAY['oms.order.view','oms.report.view']);
SELECT public.enzi_grant(code, ARRAY['oms.order.view','oms.report.view']) FROM iam.role
  WHERE code IN ('FOUNDER','LEADERSHIP_VIEWER','FINANCE_CONTROLLER','WAREHOUSE_SUPERVISOR');

-- ---------- customer messages (DQ 7.12, AC-38): six order messages on WhatsApp and Email ----------
INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status)
SELECT public.enzi_seed_uuid('tpl:' || t.code || ':' || c.ch), t.code, c.ch,
       CASE WHEN c.ch = 'email' THEN t.subj END, t.body, t.vars::jsonb, 'transactional', 'approved'
FROM (VALUES
  ('OMS_ORDER_CONFIRMED', 'Your ENZI order {{orderNo}} is confirmed',
   'Hi {{name}}, your order {{orderNo}} for INR {{total}} is confirmed. {{note}}', '["name","orderNo","total","note"]'),
  ('OMS_ORDER_SHIPPED', 'Your ENZI order {{orderNo}} has shipped',
   'Hi {{name}}, {{items}} item(s) of order {{orderNo}} shipped with {{courier}}, AWB {{awb}}. Track: {{trackingUrl}}', '["name","orderNo","items","courier","awb","trackingUrl"]'),
  ('OMS_OUT_FOR_DELIVERY', 'Your ENZI order {{orderNo}} is out for delivery',
   'Hi {{name}}, your order {{orderNo}} (AWB {{awb}}) is out for delivery today.', '["name","orderNo","awb"]'),
  ('OMS_DELIVERED', 'Your ENZI order {{orderNo}} was delivered',
   'Hi {{name}}, your order {{orderNo}} (AWB {{awb}}) was delivered. Enjoy!', '["name","orderNo","awb"]'),
  ('OMS_RETURN_RECEIVED', 'We received your ENZI return for order {{orderNo}}',
   'Hi {{name}}, we have received the returned items of order {{orderNo}} at our warehouse.', '["name","orderNo"]'),
  ('OMS_REFUND_ISSUED', 'Refund issued for ENZI order {{orderNo}}',
   'Hi {{name}}, a refund of INR {{amount}} for order {{orderNo}} was issued as {{method}}.', '["name","orderNo","amount","method"]'),
  ('OMS_DELIVERY_FAILED', 'Delivery attempt failed for ENZI order {{orderNo}}',
   'Hi {{name}}, the courier could not deliver order {{orderNo}} (attempt {{attempt}} of 3): {{reason}}. We will try again.', '["name","orderNo","attempt","reason"]')
) AS t(code, subj, body, vars)
CROSS JOIN (VALUES ('whatsapp'), ('email')) AS c(ch)
ON CONFLICT (code, channel, locale) DO NOTHING;
