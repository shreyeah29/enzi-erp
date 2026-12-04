-- 0016 CRM: Customers & Loyalty (spec §4.14, §5.17, §6.11 W10, §13.4, §13.5).
-- Customers keyed by phone, consent per channel and purpose (append-only), free membership by phone + OTP, tiers and
-- the founding-member offer, points as FIFO lots with 12-month expiry, manual adjustments through POINTS_ADJUSTMENT
-- approval, member offers (birthday, founding, early access), customer merges and deletion (anonymisation) requests.
--
-- Personal data (PII, §13.1) is encrypted at application level (AES-256-GCM, `*_enc` bytea) and masked in lists.
-- The phone is looked up and kept unique through a keyed hash (HMAC-SHA256), never stored in clear.

CREATE SEQUENCE IF NOT EXISTS crm.customer_seq START 1;
CREATE SEQUENCE IF NOT EXISTS crm.member_seq START 1;

CREATE TABLE IF NOT EXISTS crm.customer (
  id uuid PRIMARY KEY,
  customer_no varchar(20) NOT NULL UNIQUE,                 -- non-PII reference used on screens and in reports
  phone_hash char(64),                                     -- HMAC of the E.164 phone; NULL once anonymised
  phone_enc bytea,                                         -- PII
  first_name_enc bytea,                                    -- PII
  last_name_enc bytea,                                     -- PII
  email_enc bytea,                                         -- PII
  birth_date_enc bytea,                                    -- PII, for the birthday offer [OWN DQ 13.1]
  birth_month smallint CHECK (birth_month BETWEEN 1 AND 12), -- derived from birth_date so the birthday job need not decrypt
  preferred_channel text NOT NULL DEFAULT 'whatsapp' CHECK (preferred_channel IN ('whatsapp','email')),
  created_channel text NOT NULL CHECK (created_channel IN ('store','online')),
  created_location_id uuid REFERENCES org.location(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','merged','anonymised')),
  merged_into_id uuid REFERENCES crm.customer(id),
  anonymised_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (status <> 'merged' OR merged_into_id IS NOT NULL),
  CHECK (status = 'anonymised' OR phone_hash IS NOT NULL)
);
-- A phone number can belong to only one (live) customer [OWN DQ 13.2].
CREATE UNIQUE INDEX IF NOT EXISTS customer_phone_uq ON crm.customer (phone_hash) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS customer_birth_month_idx ON crm.customer (birth_month) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS crm.customer_address (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES crm.customer(id),
  type text NOT NULL DEFAULT 'shipping' CHECK (type IN ('shipping','billing')),
  address_enc bytea NOT NULL,                               -- PII: {line1, line2, line3, city, postalCode} as JSON
  state_code varchar(2),
  country_code char(2) NOT NULL DEFAULT 'IN',
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS customer_address_customer_idx ON crm.customer_address (customer_id);

-- Append-only consent history; the current consent is the latest row per (customer, channel, purpose) [OWN DQ 13.10].
CREATE TABLE IF NOT EXISTS crm.consent (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES crm.customer(id),
  channel text NOT NULL CHECK (channel IN ('whatsapp','email','sms')),
  purpose text NOT NULL CHECK (purpose IN ('transactional','marketing')),
  granted boolean NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  source text NOT NULL CHECK (source IN ('pos','web','import','back_office')),
  consent_text_version varchar(40) NOT NULL,
  location_id uuid REFERENCES org.location(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS consent_current_idx ON crm.consent (customer_id, channel, purpose, captured_at DESC);

CREATE TABLE IF NOT EXISTS crm.tier (
  id uuid PRIMARY KEY,
  code varchar(30) NOT NULL UNIQUE,
  name varchar(80) NOT NULL,
  rank smallint NOT NULL UNIQUE,
  earn_multiplier numeric(8,4) NOT NULL DEFAULT 1 CHECK (earn_multiplier > 0),
  rules_json jsonb NOT NULL DEFAULT '{}',                   -- (OD-14)
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

-- Versioned programme rules; the current rule is the latest version with valid_from <= now().
CREATE TABLE IF NOT EXISTS crm.programme_rule (
  id uuid PRIMARY KEY,
  version integer NOT NULL UNIQUE,
  earn_points_per_inr numeric(12,6) NOT NULL CHECK (earn_points_per_inr >= 0),
  redeem_inr_per_point numeric(18,4) NOT NULL CHECK (redeem_inr_per_point > 0),
  max_redeem_pct_of_bill numeric(5,2) NOT NULL CHECK (max_redeem_pct_of_bill BETWEEN 0 AND 100),
  expiry_months smallint NOT NULL DEFAULT 12 CHECK (expiry_months > 0),
  expiry_reminder_days smallint NOT NULL DEFAULT 30 CHECK (expiry_reminder_days >= 0),
  founding_member_limit_n integer NOT NULL DEFAULT 0 CHECK (founding_member_limit_n >= 0),
  founding_tier_id uuid REFERENCES crm.tier(id),
  default_tier_id uuid NOT NULL REFERENCES crm.tier(id),
  birthday_offer_benefit jsonb NOT NULL DEFAULT '{}',        -- (OD-14)
  birthday_offer_valid_days smallint NOT NULL DEFAULT 30 CHECK (birthday_offer_valid_days > 0),
  valid_from timestamptz NOT NULL DEFAULT now(),
  note varchar(500),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (founding_member_limit_n = 0 OR founding_tier_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS crm.membership (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL UNIQUE REFERENCES crm.customer(id),
  member_no varchar(20) NOT NULL UNIQUE,
  tier_id uuid NOT NULL REFERENCES crm.tier(id),
  joined_at timestamptz NOT NULL DEFAULT now(),
  join_channel text NOT NULL CHECK (join_channel IN ('store','online')),
  join_location_id uuid REFERENCES org.location(id),
  is_founding_member boolean NOT NULL DEFAULT false,
  founding_seq integer,
  otp_challenge_id uuid NOT NULL REFERENCES iam.otp_challenge(id),   -- proof of enrolment
  points_debt integer NOT NULL DEFAULT 0 CHECK (points_debt >= 0),   -- return reversal of already-spent points (§6.11)
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (is_founding_member = (founding_seq IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS membership_founding_seq_uq ON crm.membership (founding_seq) WHERE founding_seq IS NOT NULL;

CREATE TABLE IF NOT EXISTS crm.points_lot (
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES crm.membership(id),
  origin text NOT NULL CHECK (origin IN ('earn','restore_redeem','manual_adjust','merge_in')),
  earned_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  points_earned integer NOT NULL CHECK (points_earned > 0),
  points_remaining integer NOT NULL,
  source_type varchar(60), source_id uuid,
  reminder_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (points_remaining >= 0 AND points_remaining <= points_earned),
  CHECK (expires_at > earned_at)
);
CREATE INDEX IF NOT EXISTS points_lot_fifo_idx ON crm.points_lot (membership_id, expires_at, earned_at) WHERE points_remaining > 0;
CREATE INDEX IF NOT EXISTS points_lot_expiry_idx ON crm.points_lot (expires_at) WHERE points_remaining > 0;

-- Append-only ledger. Σ points per membership = Σ live lot remaining − points_debt (+ expired-and-unrecorded = 0).
CREATE TABLE IF NOT EXISTS crm.points_ledger (
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES crm.membership(id),
  entry_type text NOT NULL CHECK (entry_type IN ('earn','redeem','expire','reverse_earn','restore_redeem','manual_adjust','merge_in','merge_out')),
  points integer NOT NULL CHECK (points <> 0),
  lot_id uuid REFERENCES crm.points_lot(id),
  source_type varchar(60), source_id uuid,
  ref_source_type varchar(60), ref_source_id uuid,          -- the original document for reverse_earn / restore_redeem
  ref_lot_id uuid REFERENCES crm.points_lot(id),             -- restore_redeem / merge_in: the lot the points came from
  base_amount numeric(18,4),                                 -- eligible value for earn / reverse_earn; redeemed value for redeem
  otp_challenge_id uuid REFERENCES iam.otp_challenge(id),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  note varchar(500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (entry_type <> 'redeem' OR otp_challenge_id IS NOT NULL),
  CHECK (entry_type <> 'manual_adjust' OR approval_request_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS points_ledger_membership_idx ON crm.points_ledger (membership_id, created_at);
CREATE INDEX IF NOT EXISTS points_ledger_source_idx ON crm.points_ledger (source_type, source_id, entry_type);
CREATE INDEX IF NOT EXISTS points_ledger_ref_idx ON crm.points_ledger (ref_source_type, ref_source_id, entry_type);

CREATE TABLE IF NOT EXISTS crm.points_adjustment (
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES crm.membership(id),
  points integer NOT NULL CHECK (points <> 0),
  reason_note varchar(500) NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','rejected')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  requested_by uuid REFERENCES iam."user"(id),
  decided_by uuid REFERENCES iam."user"(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS crm.member_offer (
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES crm.membership(id),
  offer_type text NOT NULL CHECK (offer_type IN ('birthday','founding','early_access')),
  code varchar(30) NOT NULL UNIQUE,
  period_key varchar(20),                                    -- e.g. birthday year: one birthday offer per member per year
  valid_from date NOT NULL,
  valid_to date NOT NULL,
  benefit_json jsonb NOT NULL DEFAULT '{}',                  -- (OD-14)
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','redeemed','expired')),
  redeemed_source_type varchar(60), redeemed_source_id uuid,
  redeemed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (valid_to >= valid_from)
);
CREATE UNIQUE INDEX IF NOT EXISTS member_offer_period_uq ON crm.member_offer (membership_id, offer_type, period_key) WHERE period_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS crm.customer_merge (
  id uuid PRIMARY KEY,
  from_customer_id uuid NOT NULL REFERENCES crm.customer(id),
  into_customer_id uuid NOT NULL REFERENCES crm.customer(id),
  reason varchar(500) NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','completed','rejected')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  requested_by uuid REFERENCES iam."user"(id),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (from_customer_id <> into_customer_id)
);

CREATE TABLE IF NOT EXISTS crm.deletion_request (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES crm.customer(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  request_channel text NOT NULL CHECK (request_channel IN ('store','online','email','phone','back_office')),
  verification_method text CHECK (verification_method IN ('otp','document','in_person')),
  verification_otp_challenge_id uuid REFERENCES iam.otp_challenge(id),
  verified_by uuid REFERENCES iam."user"(id),
  verified_at timestamptz,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','verified','completed','rejected')),
  completed_at timestamptz,
  rejected_reason varchar(500),
  retained_fields_note text,                                 -- (OD-50)
  note varchar(500),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS deletion_request_open_uq ON crm.deletion_request (customer_id) WHERE status IN ('received','verified');

-- iam.refresh_token.customer_id was created in 0002 with a note that CRM adds the foreign key.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'refresh_token_customer_fk') THEN
    ALTER TABLE iam.refresh_token ADD CONSTRAINT refresh_token_customer_fk FOREIGN KEY (customer_id) REFERENCES crm.customer(id);
  END IF;
END $$;

-- Seed tiers and the first programme rule. Values are placeholders until the Founder and CRM decide OD-14
-- ("Rule tables exist; values to be entered"): 1 point per ₹100 net paid, ₹1 per point, at most 20% of a bill,
-- 12-month expiry and a 30-day reminder [OWN DQ 13.5], founding tier for the first 1,000 members [ASM OD-14].
INSERT INTO crm.tier (id, code, name, rank, earn_multiplier, rules_json) VALUES
  (public.enzi_seed_uuid('crm_tier:MEMBER'), 'MEMBER', 'Member', 10, 1, '{"note":"base tier [ASM OD-14]"}'),
  (public.enzi_seed_uuid('crm_tier:FOUNDING'), 'FOUNDING', 'Founding member', 20, 1.5, '{"note":"founding offer tier [ASM OD-14]"}')
ON CONFLICT (code) DO NOTHING;

INSERT INTO crm.programme_rule (id, version, earn_points_per_inr, redeem_inr_per_point, max_redeem_pct_of_bill,
  expiry_months, expiry_reminder_days, founding_member_limit_n, founding_tier_id, default_tier_id,
  birthday_offer_benefit, birthday_offer_valid_days, valid_from, note)
SELECT public.enzi_seed_uuid('crm_rule:1'), 1, 0.01, 1, 20, 12, 30, 1000,
  (SELECT id FROM crm.tier WHERE code = 'FOUNDING'), (SELECT id FROM crm.tier WHERE code = 'MEMBER'),
  '{"type":"percent_off","value":10}', 30, '2026-01-01T00:00:00Z', 'Initial placeholder values pending OD-14'
ON CONFLICT (version) DO NOTHING;

-- Customer merges need CRM Admin approval (§4.14 c). CRM_MANAGER is the CRM admin role in §11.2 [ASM].
INSERT INTO wf.approval_policy (id, code, doc_type, description, condition_json, priority, active) VALUES
  (public.enzi_seed_uuid('pol:CUSTOMER_MERGE'), 'CUSTOMER_MERGE', 'CUSTOMER', 'Merging duplicate customers (CRM admin)', '{}', 100, true)
ON CONFLICT (code) DO NOTHING;
INSERT INTO wf.approval_policy_step (id, policy_id, step_no, approver_role_id, timeout_hours)
SELECT public.enzi_seed_uuid('step:CUSTOMER_MERGE:1'), p.id, 1, r.id, 48
FROM wf.approval_policy p JOIN iam.role r ON r.code = 'CRM_MANAGER' WHERE p.code = 'CUSTOMER_MERGE'
ON CONFLICT (policy_id, step_no) DO NOTHING;

-- Message templates. OTP by SMS (I6); points-expiry reminders and birthday offers are marketing and therefore
-- consent-gated (§6.11, §13.5, AC-42); the welcome message is transactional.
INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status) VALUES
  (public.enzi_seed_uuid('tpl:CRM_OTP:sms'), 'CRM_OTP', 'sms', NULL,
   'Your ENZI verification code is {{code}}. It is valid for 5 minutes. Do not share it.', '["code"]', 'otp', 'approved'),
  (public.enzi_seed_uuid('tpl:CRM_MEMBER_WELCOME:whatsapp'), 'CRM_MEMBER_WELCOME', 'whatsapp', NULL,
   'Welcome to ENZI, your member number is {{memberNo}} ({{tier}}).', '["memberNo","tier"]', 'transactional', 'approved'),
  (public.enzi_seed_uuid('tpl:CRM_MEMBER_WELCOME:email'), 'CRM_MEMBER_WELCOME', 'email', 'Welcome to ENZI',
   'Welcome to ENZI, your member number is {{memberNo}} ({{tier}}).', '["memberNo","tier"]', 'transactional', 'approved'),
  (public.enzi_seed_uuid('tpl:CRM_POINTS_EXPIRING:whatsapp'), 'CRM_POINTS_EXPIRING', 'whatsapp', NULL,
   '{{points}} ENZI points expire on {{expiresOn}}. Use them in store or online before then.', '["points","expiresOn"]', 'marketing', 'approved'),
  (public.enzi_seed_uuid('tpl:CRM_POINTS_EXPIRING:email'), 'CRM_POINTS_EXPIRING', 'email', 'Your ENZI points expire on {{expiresOn}}',
   '{{points}} ENZI points expire on {{expiresOn}}. Use them in store or online before then.', '["points","expiresOn"]', 'marketing', 'approved'),
  (public.enzi_seed_uuid('tpl:CRM_BIRTHDAY_OFFER:whatsapp'), 'CRM_BIRTHDAY_OFFER', 'whatsapp', NULL,
   'Happy birthday from ENZI! Your birthday offer code {{code}} is valid until {{validTo}}.', '["code","validTo"]', 'marketing', 'approved'),
  (public.enzi_seed_uuid('tpl:CRM_BIRTHDAY_OFFER:email'), 'CRM_BIRTHDAY_OFFER', 'email', 'A birthday gift from ENZI',
   'Happy birthday from ENZI! Your birthday offer code {{code}} is valid until {{validTo}}.', '["code","validTo"]', 'marketing', 'approved')
ON CONFLICT (code, channel, locale) DO NOTHING;

-- Permissions (§4.14 f, §11.3 rows "Customers and consents (PII)" and "Membership, points").
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:crm.customer.view'), 'crm.customer.view', 'Look up customers (PII masked)', false),
  (public.enzi_seed_uuid('perm:crm.customer.create'), 'crm.customer.create', 'Create customers and capture consent', false),
  (public.enzi_seed_uuid('perm:crm.customer.modify'), 'crm.customer.modify', 'Modify customer details, addresses and consent', false),
  (public.enzi_seed_uuid('perm:crm.customer.view_pii'), 'crm.customer.view_pii', 'View unmasked customer personal data (audited)', true),
  (public.enzi_seed_uuid('perm:crm.customer.export'), 'crm.customer.export', 'Export customer personal data', true),
  (public.enzi_seed_uuid('perm:crm.customer.merge'), 'crm.customer.merge', 'Request customer merges', false),
  (public.enzi_seed_uuid('perm:crm.member.enrol'), 'crm.member.enrol', 'Enrol members (phone + OTP)', false),
  (public.enzi_seed_uuid('perm:crm.member.view'), 'crm.member.view', 'View memberships, balances and points history', false),
  (public.enzi_seed_uuid('perm:crm.member.modify'), 'crm.member.modify', 'Change a membership tier or status', false),
  (public.enzi_seed_uuid('perm:crm.points.redeem'), 'crm.points.redeem', 'Redeem points (with OTP)', false),
  (public.enzi_seed_uuid('perm:crm.points.adjust'), 'crm.points.adjust', 'Request manual point adjustments', true),
  (public.enzi_seed_uuid('perm:crm.programme.manage'), 'crm.programme.manage', 'Maintain tiers and programme rules', true),
  (public.enzi_seed_uuid('perm:crm.offer.view'), 'crm.offer.view', 'View member offers', false),
  (public.enzi_seed_uuid('perm:crm.offer.manage'), 'crm.offer.manage', 'Issue member offers', false),
  (public.enzi_seed_uuid('perm:crm.report.view'), 'crm.report.view', 'Loyalty reports (members, liability, expiring points)', false),
  (public.enzi_seed_uuid('perm:crm.privacy.deletion.manage'), 'crm.privacy.deletion.manage', 'Handle customer deletion requests', true)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant('STORE_STAFF', ARRAY['crm.customer.view','crm.customer.create','crm.customer.modify',
  'crm.member.enrol','crm.member.view','crm.points.redeem','crm.offer.view']);
SELECT public.enzi_grant('STORE_MANAGER', ARRAY['crm.customer.view','crm.customer.create','crm.customer.modify',
  'crm.member.enrol','crm.member.view','crm.points.redeem','crm.offer.view']);
SELECT public.enzi_grant('ECOM_OPS', ARRAY['crm.customer.view','crm.customer.modify','crm.customer.view_pii',
  'crm.member.view','crm.offer.view']);
SELECT public.enzi_grant('CS_AGENT', ARRAY['crm.customer.view','crm.customer.modify','crm.customer.view_pii',
  'crm.member.view','crm.offer.view']);
SELECT public.enzi_grant('CRM_MANAGER', ARRAY['crm.customer.view','crm.customer.create','crm.customer.modify',
  'crm.customer.view_pii','crm.customer.export','crm.customer.merge','crm.member.enrol','crm.member.view',
  'crm.member.modify','crm.points.adjust','crm.programme.manage','crm.offer.view','crm.offer.manage','crm.report.view',
  'msg.message.view']);
SELECT public.enzi_grant('PRIVACY_OFFICER', ARRAY['crm.customer.view','crm.customer.view_pii','crm.customer.export',
  'crm.member.view','crm.privacy.deletion.manage']);
SELECT public.enzi_grant('FOUNDER', ARRAY['crm.customer.view','crm.member.view','crm.offer.view','crm.report.view']);
SELECT public.enzi_grant('FINANCE_CONTROLLER', ARRAY['crm.member.view','crm.report.view']);
SELECT public.enzi_grant('AP_ACCOUNTANT', ARRAY['crm.member.view']);
