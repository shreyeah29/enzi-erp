-- 0021 CS: Customer Service (spec §4.15, §5.18, §6.15, §8.2 CS row, §8.4, §11.3 "CS cases, reviews").
-- A case queue for the dedicated customer service person [OWN DQ 9.11]: delivery complaints, negative reviews
-- [OWN DQ 11.2] and general queries. Cases link to a CRM customer and optionally to an order, fulfilment, sale or
-- return (by id only: OMS, POS and RTN own those tables). Categories (complaint reasons), SLA per priority, notes
-- (internal, inbound copied in, outbound replies sent through PLT msg) and attachments (PLT doc).

-- Complaint reasons, reported as "complaint reasons" (§4.15 e) [ASM: seed list below; maintained in Back Office].
CREATE TABLE IF NOT EXISTS cs.case_category (
  id uuid PRIMARY KEY,
  code varchar(30) NOT NULL UNIQUE CHECK (code ~ '^[A-Z][A-Z0-9_]*$'),
  name varchar(100) NOT NULL,
  case_type text NOT NULL CHECK (case_type IN ('delivery_complaint','negative_review','order_query','return_query','other')),
  default_priority text NOT NULL DEFAULT 'medium' CHECK (default_priority IN ('low','medium','high','urgent')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

-- SLA per priority: hours to the first customer reply and to resolution [ASM: no SLA is defined in the spec].
CREATE TABLE IF NOT EXISTS cs.sla_policy (
  id uuid PRIMARY KEY,
  priority text NOT NULL UNIQUE CHECK (priority IN ('low','medium','high','urgent')),
  first_response_hours integer NOT NULL CHECK (first_response_hours > 0),
  resolution_hours integer NOT NULL CHECK (resolution_hours > 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE SEQUENCE IF NOT EXISTS cs.case_seq START 1;

CREATE TABLE IF NOT EXISTS cs."case" (
  id uuid PRIMARY KEY,
  case_no varchar(20) NOT NULL UNIQUE,
  customer_id uuid REFERENCES crm.customer(id),             -- null only for system cases whose customer is unknown
  case_type text NOT NULL CHECK (case_type IN ('delivery_complaint','negative_review','order_query','return_query','other')),
  category_id uuid REFERENCES cs.case_category(id),
  source text NOT NULL CHECK (source IN ('phone','email','whatsapp','review_site','system')),
  subject varchar(200) NOT NULL,
  description text,
  -- Order, fulfilment, sale or return the case is about. No FK: OMS / POS / RTN own those tables.
  related_type text CHECK (related_type IN ('om.order','om.fulfilment','pos.sale','rtn.return')),
  related_id uuid,
  legal_entity_id uuid REFERENCES org.legal_entity(id),     -- scope for store / entity-scoped viewers
  location_id uuid REFERENCES org.location(id),
  rating smallint CHECK (rating BETWEEN 1 AND 5),           -- for reviews
  review_source varchar(60),                                -- e.g. google, marketplace name (OD-48: manual entry)
  review_ref varchar(500),                                  -- review URL or id on the source
  reviewed_at timestamptz,
  priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  assigned_to uuid REFERENCES iam."user"(id),               -- [OWN DQ 9.11]
  first_response_due_at timestamptz,
  first_response_at timestamptz,
  sla_due_at timestamptz NOT NULL,
  sla_breached_at timestamptz,
  exception_id uuid REFERENCES ctl.exception(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')),
  resolution_note text,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES iam."user"(id),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((related_type IS NULL) = (related_id IS NULL)),
  CHECK (case_type <> 'negative_review' OR rating IS NOT NULL),
  -- §4.15 (c): a case cannot be resolved or closed without a resolution note.
  CHECK (status NOT IN ('resolved','closed') OR (resolution_note IS NOT NULL AND length(trim(resolution_note)) > 0))
);
CREATE INDEX IF NOT EXISTS case_status_idx ON cs."case" (status, sla_due_at);
CREATE INDEX IF NOT EXISTS case_assignee_idx ON cs."case" (assigned_to, status);
CREATE INDEX IF NOT EXISTS case_customer_idx ON cs."case" (customer_id);
CREATE INDEX IF NOT EXISTS case_related_idx ON cs."case" (related_type, related_id);
-- One open system case per related document (repeat delivery failures add a note instead of a new case).
CREATE UNIQUE INDEX IF NOT EXISTS case_one_open_system ON cs."case" (case_type, related_type, related_id)
  WHERE source = 'system' AND status IN ('open','in_progress');

CREATE TABLE IF NOT EXISTS cs.case_note (
  id uuid PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES cs."case"(id),
  kind text NOT NULL CHECK (kind IN ('internal','inbound','outbound','system')),
  channel text CHECK (channel IN ('phone','email','whatsapp','sms')),
  note text NOT NULL,
  is_customer_visible boolean NOT NULL DEFAULT false,
  message_id uuid REFERENCES msg.message(id),
  author_id uuid REFERENCES iam."user"(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (kind <> 'outbound' OR is_customer_visible)
);
CREATE INDEX IF NOT EXISTS case_note_case_idx ON cs.case_note (case_id, created_at);
-- Notes are a history: never edited or deleted.
DROP TRIGGER IF EXISTS case_note_append_only ON cs.case_note;
CREATE TRIGGER case_note_append_only BEFORE UPDATE OR DELETE ON cs.case_note
  FOR EACH ROW EXECUTE FUNCTION public.enzi_forbid_change();

-- Seeds.
INSERT INTO cs.sla_policy (id, priority, first_response_hours, resolution_hours) VALUES
  (public.enzi_seed_uuid('cs_sla:urgent'), 'urgent', 1, 8),
  (public.enzi_seed_uuid('cs_sla:high'), 'high', 4, 24),
  (public.enzi_seed_uuid('cs_sla:medium'), 'medium', 8, 48),
  (public.enzi_seed_uuid('cs_sla:low'), 'low', 24, 96)
ON CONFLICT (priority) DO NOTHING;

INSERT INTO cs.case_category (id, code, name, case_type, default_priority) VALUES
  (public.enzi_seed_uuid('cs_cat:DELIVERY_FAILED'), 'DELIVERY_FAILED', 'Delivery attempt failed', 'delivery_complaint', 'high'),
  (public.enzi_seed_uuid('cs_cat:DELIVERY_LATE'), 'DELIVERY_LATE', 'Delivery late', 'delivery_complaint', 'medium'),
  (public.enzi_seed_uuid('cs_cat:RTO'), 'RTO', 'Returned to origin', 'delivery_complaint', 'high'),
  (public.enzi_seed_uuid('cs_cat:DAMAGED'), 'DAMAGED', 'Damaged item received', 'delivery_complaint', 'high'),
  (public.enzi_seed_uuid('cs_cat:WRONG_ITEM'), 'WRONG_ITEM', 'Wrong item or size received', 'delivery_complaint', 'high'),
  (public.enzi_seed_uuid('cs_cat:PRODUCT_QUALITY'), 'PRODUCT_QUALITY', 'Product quality', 'negative_review', 'medium'),
  (public.enzi_seed_uuid('cs_cat:SIZE_FIT'), 'SIZE_FIT', 'Size and fit', 'negative_review', 'medium'),
  (public.enzi_seed_uuid('cs_cat:SERVICE'), 'SERVICE', 'Store or service experience', 'negative_review', 'medium'),
  (public.enzi_seed_uuid('cs_cat:ORDER_STATUS'), 'ORDER_STATUS', 'Order status', 'order_query', 'low'),
  (public.enzi_seed_uuid('cs_cat:CHANGE_CANCEL'), 'CHANGE_CANCEL', 'Change size or cancel', 'order_query', 'medium'),
  (public.enzi_seed_uuid('cs_cat:REFUND_STATUS'), 'REFUND_STATUS', 'Refund or store credit status', 'return_query', 'medium'),
  (public.enzi_seed_uuid('cs_cat:RETURN_REJECTED'), 'RETURN_REJECTED', 'Return rejected at inspection', 'return_query', 'high'),
  (public.enzi_seed_uuid('cs_cat:GENERAL'), 'GENERAL', 'General query', 'other', 'low')
ON CONFLICT (code) DO NOTHING;

INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status) VALUES
  (public.enzi_seed_uuid('tpl:CS_CASE_REPLY:whatsapp'), 'CS_CASE_REPLY', 'whatsapp', NULL,
   'Hi {{firstName}}, about your ENZI request {{caseNo}}: {{message}}', '["firstName","caseNo","message"]', 'transactional', 'approved'),
  (public.enzi_seed_uuid('tpl:CS_CASE_REPLY:email'), 'CS_CASE_REPLY', 'email', 'Your ENZI request {{caseNo}}',
   'Hi {{firstName}}, about your ENZI request {{caseNo}}: {{message}}', '["firstName","caseNo","message"]', 'transactional', 'approved'),
  (public.enzi_seed_uuid('tpl:CS_CASE_ASSIGNED:email'), 'CS_CASE_ASSIGNED', 'email', 'Case {{caseNo}} assigned to you',
   'Case {{caseNo}} ({{caseType}}, {{priority}}): {{subject}}. SLA due {{slaDueAt}}.', '["caseNo","caseType","priority","subject","slaDueAt"]', 'transactional', 'approved'),
  (public.enzi_seed_uuid('tpl:CS_CASE_SLA_BREACHED:email'), 'CS_CASE_SLA_BREACHED', 'email', 'Case {{caseNo}} is past its SLA',
   'Case {{caseNo}} ({{caseType}}) assigned to {{assignee}} passed its SLA {{slaDueAt}}: {{subject}}.', '["caseNo","caseType","assignee","slaDueAt","subject"]', 'transactional', 'approved')
ON CONFLICT (code, channel, locale) DO NOTHING;

-- Permissions (§4.15 f, §11.3 row "CS cases, reviews": FOUNDER V; STORE MGR/STAFF V; ECOM OPS / CS C M A(close);
-- CRM MGR V). Supervising (assigning to others, SLA settings) is the E-commerce Manager's (ECOM_OPS) [ASM].
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:cs.case.view'), 'cs.case.view', 'View customer service cases and reviews', false),
  (public.enzi_seed_uuid('perm:cs.case.create'), 'cs.case.create', 'Open cases and enter negative reviews', false),
  (public.enzi_seed_uuid('perm:cs.case.work'), 'cs.case.work', 'Work cases: notes, customer replies, attachments, resolve', false),
  (public.enzi_seed_uuid('perm:cs.case.close'), 'cs.case.close', 'Close and reopen cases', false),
  (public.enzi_seed_uuid('perm:cs.case.assign'), 'cs.case.assign', 'Assign cases to agents (supervise)', false),
  (public.enzi_seed_uuid('perm:cs.config.manage'), 'cs.config.manage', 'Maintain case categories and SLA', false),
  (public.enzi_seed_uuid('perm:cs.report.view'), 'cs.report.view', 'Customer service reports', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant('CS_AGENT', ARRAY['cs.case.view','cs.case.create','cs.case.work','cs.case.close','cs.report.view']);
SELECT public.enzi_grant('ECOM_OPS', ARRAY['cs.case.view','cs.case.create','cs.case.work','cs.case.close','cs.case.assign',
  'cs.config.manage','cs.report.view']);
SELECT public.enzi_grant('FOUNDER', ARRAY['cs.case.view','cs.report.view']);
SELECT public.enzi_grant('CRM_MANAGER', ARRAY['cs.case.view']);
SELECT public.enzi_grant('STORE_MANAGER', ARRAY['cs.case.view']);
SELECT public.enzi_grant('STORE_STAFF', ARRAY['cs.case.view']);
