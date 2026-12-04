-- 0002 Platform core: org, iam, wf, doc, msg, intg, audit (spec §5.4).
-- Standard columns (id, created_at, created_by, updated_at, updated_by, row_version) on every business table.

-- ---------- helpers ----------
-- Deterministic RFC 4122 version-4 UUID from a seed key, for reference data that later migrations refer to.
CREATE OR REPLACE FUNCTION public.enzi_seed_uuid(seed text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT (substr(h, 1, 12) || '4' || substr(h, 14, 3) || substr('89ab', (get_byte(decode(substr(h, 17, 2), 'hex'), 0) % 4) + 1, 1)
          || substr(h, 18, 15))::uuid
  FROM (SELECT md5(seed) AS h) x;
$$;

CREATE OR REPLACE FUNCTION public.enzi_forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table %.% is append-only', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;

-- ---------- org ----------
CREATE TABLE IF NOT EXISTS org.currency (
  code char(3) PRIMARY KEY,
  name varchar(60) NOT NULL,
  minor_units smallint NOT NULL CHECK (minor_units BETWEEN 0 AND 4)
);

CREATE TABLE IF NOT EXISTS org.legal_entity (
  id uuid PRIMARY KEY,
  code varchar(10) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  country_code char(2) NOT NULL,
  functional_currency char(3) NOT NULL REFERENCES org.currency(code),
  timezone varchar(40) NOT NULL,
  registration_no varchar(50),
  holds_stock boolean NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS org.tax_registration (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  tax_type text NOT NULL CHECK (tax_type IN ('IN_GST','SG_GST','OTHER')),
  registration_no varchar(20) NOT NULL,
  state_code char(2),
  effective_from date, effective_to date,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (tax_type, registration_no),
  CHECK (tax_type <> 'IN_GST' OR (state_code IS NOT NULL
         AND registration_no ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'
         AND substr(registration_no,1,2) = state_code))
);

CREATE TABLE IF NOT EXISTS org.location (
  id uuid PRIMARY KEY,
  code varchar(20) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  type text NOT NULL CHECK (type IN ('warehouse','store','office','supplier_site','in_transit','customs')),
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  tax_registration_id uuid REFERENCES org.tax_registration(id),
  supplier_id uuid,  -- FK to src.supplier added by the SRC migration
  address_line1 varchar(200), address_line2 varchar(200), address_line3 varchar(200),
  city varchar(100), state_code char(2), postal_code varchar(12), country_code char(2),
  is_online_fulfilment boolean NOT NULL DEFAULT false,
  is_sellable boolean NOT NULL DEFAULT false,
  opened_on date, closed_on date,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('planned','active','closed')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (type <> 'store' OR city IS NOT NULL),
  CHECK (type <> 'supplier_site' OR supplier_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS org.fx_rate (
  id uuid PRIMARY KEY,
  from_currency char(3) NOT NULL REFERENCES org.currency(code),
  to_currency char(3) NOT NULL REFERENCES org.currency(code),
  rate_date date NOT NULL,
  rate numeric(18,8) NOT NULL CHECK (rate > 0),
  rate_type text NOT NULL CHECK (rate_type IN ('reference','bank_actual','customs')),
  source varchar(50) NOT NULL DEFAULT 'manual',
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (from_currency, to_currency, rate_date, rate_type, source)
);

CREATE TABLE IF NOT EXISTS org.uom (
  code varchar(10) PRIMARY KEY,
  name varchar(40) NOT NULL,
  dimension text NOT NULL CHECK (dimension IN ('count','length','mass','package'))
);

CREATE TABLE IF NOT EXISTS org.uom_conversion (
  id uuid PRIMARY KEY,
  material_id uuid,  -- FK to pim.material added by the PIM migration; NULL = global
  from_uom varchar(10) NOT NULL REFERENCES org.uom(code),
  to_uom varchar(10) NOT NULL REFERENCES org.uom(code),
  factor numeric(18,8) NOT NULL CHECK (factor > 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS uom_conversion_uq
  ON org.uom_conversion (coalesce(material_id, '00000000-0000-0000-0000-000000000000'::uuid), from_uom, to_uom);

CREATE TABLE IF NOT EXISTS org.number_series (
  id uuid PRIMARY KEY,
  doc_type varchar(40) NOT NULL,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  tax_registration_id uuid REFERENCES org.tax_registration(id),
  location_id uuid REFERENCES org.location(id),
  fiscal_year varchar(9) NOT NULL,
  prefix varchar(16) NOT NULL,
  pad_width smallint NOT NULL DEFAULT 5 CHECK (pad_width BETWEEN 1 AND 12),
  next_value bigint NOT NULL DEFAULT 1 CHECK (next_value > 0),
  gap_free boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS number_series_uq ON org.number_series (
  doc_type, legal_entity_id,
  coalesce(tax_registration_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(location_id, '00000000-0000-0000-0000-000000000000'::uuid), fiscal_year);

CREATE TABLE IF NOT EXISTS org.fiscal_period (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  fiscal_year varchar(9) NOT NULL,
  period_no smallint NOT NULL CHECK (period_no BETWEEN 1 AND 13),
  start_date date NOT NULL,
  end_date date NOT NULL CHECK (end_date >= start_date),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','soft_closed','closed')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (legal_entity_id, fiscal_year, period_no),
  EXCLUDE USING gist (legal_entity_id WITH =, daterange(start_date, end_date, '[]') WITH &&) WHERE (period_no <> 13)
);

CREATE TABLE IF NOT EXISTS org.reason_code (
  id uuid PRIMARY KEY,
  domain text NOT NULL CHECK (domain IN ('adjustment','count_variance','delay','return','cancellation','cash_difference',
                                         'exception_resolution','po_change','discrepancy','defect')),
  code varchar(20) NOT NULL,
  description varchar(200) NOT NULL,
  requires_note boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (domain, code)
);

-- ---------- iam ----------
CREATE TABLE IF NOT EXISTS iam."user" (
  id uuid PRIMARY KEY,
  email citext NOT NULL UNIQUE,
  display_name varchar(120) NOT NULL,
  employee_id uuid,  -- FK to hr.employee added by the HR migration
  user_type text NOT NULL DEFAULT 'staff' CHECK (user_type IN ('staff','external_reviewer','agency_inspector','service')),
  password_hash text,
  mfa_secret text,          -- RESTRICTED: AES-256-GCM ciphertext (app-level encryption)
  mfa_enrolled boolean NOT NULL DEFAULT false,
  mfa_required boolean NOT NULL DEFAULT false,
  pin_hash text,            -- POS staff PIN (spec §7.7)
  failed_logins smallint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','locked','deactivated')),
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS iam.role (
  id uuid PRIMARY KEY,
  code varchar(40) NOT NULL UNIQUE,
  name varchar(120) NOT NULL,
  is_system boolean NOT NULL DEFAULT false,
  default_scope text NOT NULL DEFAULT 'global' CHECK (default_scope IN ('global','legal_entity','location','self')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS iam.permission (
  id uuid PRIMARY KEY,
  code varchar(80) NOT NULL UNIQUE CHECK (code ~ '^[a-z]+(\.[a-z_]+)+$'),
  description varchar(200) NOT NULL,
  is_sensitive boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS iam.role_permission (
  role_id uuid NOT NULL REFERENCES iam.role(id),
  permission_id uuid NOT NULL REFERENCES iam.permission(id),
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS iam.role_assignment (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES iam."user"(id),
  role_id uuid NOT NULL REFERENCES iam.role(id),
  scope_type text NOT NULL CHECK (scope_type IN ('global','legal_entity','location')),
  scope_id uuid,
  valid_from date, valid_to date,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((scope_type = 'global') = (scope_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS role_assignment_uq ON iam.role_assignment
  (user_id, role_id, scope_type, coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE IF NOT EXISTS iam.device (
  id uuid PRIMARY KEY,
  location_id uuid NOT NULL REFERENCES org.location(id),
  device_type text NOT NULL CHECK (device_type IN ('till_pc','tablet','handheld','field_phone')),
  label varchar(60),
  device_token_hash text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS iam.api_client (
  id uuid PRIMARY KEY,
  name varchar(120) NOT NULL UNIQUE,
  key_prefix varchar(12) NOT NULL UNIQUE,
  key_hash text NOT NULL,
  scopes text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS iam.refresh_token (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES iam."user"(id),
  customer_id uuid,  -- FK to crm.customer added by the CRM migration
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  replaced_by uuid,
  device_id uuid REFERENCES iam.device(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NULL) <> (customer_id IS NULL))
);

CREATE TABLE IF NOT EXISTS iam.otp_challenge (
  id uuid PRIMARY KEY,
  phone varchar(16) NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  purpose text NOT NULL CHECK (purpose IN ('customer_login','member_enrol','points_redeem','guest_checkout')),
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts <= 5),
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS otp_challenge_phone_idx ON iam.otp_challenge (phone, created_at DESC);

-- ---------- wf ----------
CREATE TABLE IF NOT EXISTS wf.approval_policy (
  id uuid PRIMARY KEY,
  code varchar(40) NOT NULL UNIQUE,
  doc_type varchar(40) NOT NULL,
  description varchar(200) NOT NULL,
  condition_json jsonb NOT NULL DEFAULT '{}',
  priority smallint NOT NULL DEFAULT 100,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS wf.approval_policy_step (
  id uuid PRIMARY KEY,
  policy_id uuid NOT NULL REFERENCES wf.approval_policy(id),
  step_no smallint NOT NULL,
  approver_role_id uuid REFERENCES iam.role(id),
  approver_user_id uuid REFERENCES iam."user"(id),
  min_approvals smallint NOT NULL DEFAULT 1 CHECK (min_approvals >= 1),
  timeout_hours integer,
  UNIQUE (policy_id, step_no),
  CHECK ((approver_role_id IS NULL) <> (approver_user_id IS NULL))
);

CREATE TABLE IF NOT EXISTS wf.approval_request (
  id uuid PRIMARY KEY,
  policy_id uuid NOT NULL REFERENCES wf.approval_policy(id),
  subject_type varchar(60) NOT NULL,
  subject_id uuid NOT NULL,
  subject_snapshot jsonb NOT NULL,
  legal_entity_id uuid REFERENCES org.legal_entity(id),
  location_id uuid REFERENCES org.location(id),
  requested_by uuid NOT NULL REFERENCES iam."user"(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled','expired')),
  current_step smallint NOT NULL DEFAULT 1,
  step_due_at timestamptz,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS approval_request_subject_idx ON wf.approval_request (subject_type, subject_id);
CREATE UNIQUE INDEX IF NOT EXISTS approval_request_one_pending ON wf.approval_request (subject_type, subject_id, policy_id)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS wf.approval_decision (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES wf.approval_request(id),
  step_no smallint NOT NULL,
  decided_by uuid NOT NULL REFERENCES iam."user"(id),
  decision text NOT NULL CHECK (decision IN ('approve','reject')),
  comment text,
  channel text NOT NULL DEFAULT 'web' CHECK (channel IN ('web','email_link','whatsapp_link','mobile')),
  decided_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, step_no, decided_by),
  CHECK (decision <> 'reject' OR (comment IS NOT NULL AND length(trim(comment)) > 0))
);

-- ---------- doc ----------
CREATE TABLE IF NOT EXISTS doc.file_object (
  id uuid PRIMARY KEY,
  storage_key varchar(300) NOT NULL UNIQUE,
  original_name varchar(255) NOT NULL,
  mime_type varchar(100) NOT NULL,
  size_bytes bigint CHECK (size_bytes >= 0),
  sha256 char(64),
  retention_class text NOT NULL CHECK (retention_class IN ('invoice_8y','photo_2y','hr_record','customer_pii','general')),
  delete_after date,
  legal_hold boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','stored','purged')),
  uploaded_by uuid REFERENCES iam."user"(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS doc.attachment (
  id uuid PRIMARY KEY,
  file_id uuid NOT NULL REFERENCES doc.file_object(id),
  subject_type varchar(60) NOT NULL,
  subject_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('inspection_photo','shipment_doc','receipt','tech_pack','factory_report',
                                           'damage_photo','product_image','contract','other')),
  caption varchar(300),
  captured_at timestamptz,
  geo_lat numeric(9,6), geo_lng numeric(9,6),
  sort_order smallint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS attachment_subject_idx ON doc.attachment (subject_type, subject_id);

-- ---------- msg ----------
CREATE TABLE IF NOT EXISTS msg.template (
  id uuid PRIMARY KEY,
  code varchar(60) NOT NULL,
  channel text NOT NULL CHECK (channel IN ('whatsapp','email','sms')),
  locale varchar(10) NOT NULL DEFAULT 'en-IN',
  event_code varchar(60),
  provider_template_id varchar(100),
  subject varchar(200),
  body text NOT NULL,
  variables jsonb NOT NULL DEFAULT '[]',
  category text NOT NULL CHECK (category IN ('transactional','marketing','otp')),
  version integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','retired')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (code, channel, locale)
);

CREATE TABLE IF NOT EXISTS msg.message (
  id uuid PRIMARY KEY,
  template_id uuid REFERENCES msg.template(id),
  channel text NOT NULL CHECK (channel IN ('whatsapp','email','sms')),
  recipient varchar(200) NOT NULL,   -- PII
  customer_id uuid,
  user_id uuid REFERENCES iam."user"(id),
  payload jsonb NOT NULL DEFAULT '{}',
  rendered_subject varchar(200),
  rendered_body text,
  related_type varchar(60), related_id uuid,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','delivered','read','failed','suppressed_no_consent')),
  provider_message_id varchar(120),
  error text,
  attempts smallint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS message_queued_idx ON msg.message (created_at) WHERE status = 'queued';

-- ---------- intg ----------
CREATE TABLE IF NOT EXISTS intg.outbox_event (
  id uuid PRIMARY KEY,
  event_type varchar(80) NOT NULL,
  aggregate_type varchar(60) NOT NULL,
  aggregate_id uuid NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS outbox_unpublished_idx ON intg.outbox_event (occurred_at) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS intg.event_delivery (
  id uuid PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES intg.outbox_event(id),
  subscriber varchar(80) NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','dead')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  processed_at timestamptz,
  UNIQUE (subscriber, event_id)
);
CREATE INDEX IF NOT EXISTS event_delivery_due_idx ON intg.event_delivery (next_attempt_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS intg.inbound_webhook (
  id uuid PRIMARY KEY,
  provider varchar(40) NOT NULL,
  event_id varchar(120) NOT NULL,
  signature_valid boolean NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  result text,
  UNIQUE (provider, event_id)
);

CREATE TABLE IF NOT EXISTS intg.endpoint (
  id uuid PRIMARY KEY,
  provider varchar(40) NOT NULL,
  purpose varchar(60) NOT NULL,
  base_url varchar(300),
  credential_ref varchar(200),  -- secret-manager key, never the secret
  status text NOT NULL DEFAULT 'inactive' CHECK (status IN ('active','inactive','sandbox')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (provider, purpose)
);

CREATE TABLE IF NOT EXISTS intg.idempotency_key (
  key varchar(100) NOT NULL,
  actor_id uuid,
  scope varchar(120) NOT NULL,
  request_hash char(64) NOT NULL,
  response_status integer,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS intg.job_run (
  id uuid PRIMARY KEY,
  job_code varchar(60) NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed')),
  detail jsonb
);

-- ---------- audit (append-only, AC-06) ----------
CREATE TABLE IF NOT EXISTS audit.audit_log (
  id uuid PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('user','customer','device','api_client','system','anonymous')),
  actor_id uuid,
  action text NOT NULL CHECK (action IN ('create','update','state_change','approve','reject','export','login','login_failed',
                                         'view_sensitive','denied','delete')),
  subject_type varchar(60) NOT NULL,
  subject_id uuid,
  before jsonb,
  after jsonb,
  ip inet,
  device_id uuid,
  request_id varchar(64)
);
CREATE INDEX IF NOT EXISTS audit_subject_idx ON audit.audit_log (subject_type, subject_id, occurred_at);
CREATE INDEX IF NOT EXISTS audit_actor_idx ON audit.audit_log (actor_id, occurred_at);
DROP TRIGGER IF EXISTS audit_log_append_only ON audit.audit_log;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.enzi_forbid_change();
DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit.audit_log;
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.enzi_forbid_change();

-- ---------- reference data ----------
INSERT INTO org.currency (code, name, minor_units) VALUES
  ('INR','Indian rupee',2), ('SGD','Singapore dollar',2), ('USD','US dollar',2), ('EUR','Euro',2),
  ('CNY','Chinese yuan',2), ('VND','Vietnamese dong',0), ('BDT','Bangladeshi taka',2), ('LKR','Sri Lankan rupee',2),
  ('TRY','Turkish lira',2), ('GBP','Pound sterling',2), ('JPY','Japanese yen',0), ('TWD','New Taiwan dollar',2),
  ('KRW','South Korean won',0), ('THB','Thai baht',2), ('IDR','Indonesian rupiah',2), ('HKD','Hong Kong dollar',2)
ON CONFLICT (code) DO NOTHING;

INSERT INTO org.uom (code, name, dimension) VALUES
  ('PCS','Pieces','count'), ('PR','Pairs','count'), ('M','Metre','length'), ('YD','Yard','length'), ('CM','Centimetre','length'),
  ('KG','Kilogram','mass'), ('G','Gram','mass'), ('ROLL','Roll','package'), ('CTN','Carton','package'), ('CONE','Cone','package')
ON CONFLICT (code) DO NOTHING;

INSERT INTO org.uom_conversion (id, material_id, from_uom, to_uom, factor) VALUES
  ('01900000-0000-7000-8000-000000000001', NULL, 'YD', 'M', 0.9144),
  ('01900000-0000-7000-8000-000000000002', NULL, 'M', 'YD', 1.09361330),
  ('01900000-0000-7000-8000-000000000003', NULL, 'KG', 'G', 1000),
  ('01900000-0000-7000-8000-000000000004', NULL, 'G', 'KG', 0.001),
  ('01900000-0000-7000-8000-000000000005', NULL, 'M', 'CM', 100),
  ('01900000-0000-7000-8000-000000000006', NULL, 'CM', 'M', 0.01)
ON CONFLICT DO NOTHING;
