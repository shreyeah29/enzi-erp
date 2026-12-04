-- 0008 HR core (spec §4.17, §5.20, §6.14 W11): employees, restricted compensation and bank details, trips,
-- founder-only allowance top-ups and expense claims with receipts. Attendance, punches, per-visit engagements and
-- payroll periods / inputs / results arrive in M4 (OD-12, OD-43); they reference hr.employee(id) and hr.expense_claim.

CREATE TABLE IF NOT EXISTS hr.employee (
  id uuid PRIMARY KEY,
  employee_no varchar(30) NOT NULL UNIQUE,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),      -- employing entity [OWN DQ 10.1]
  user_id uuid UNIQUE REFERENCES iam."user"(id),                      -- login, when the person uses ENZI
  full_name varchar(160) NOT NULL,                                    -- PII
  personal_phone varchar(30),                                         -- PII
  personal_email varchar(200),                                        -- PII
  employment_type text NOT NULL CHECK (employment_type IN ('full_time','contract','per_visit_inspector')),
  job_title varchar(120),
  department varchar(120),     -- free text per §5.20; no department / designation master in the spec
  location_id uuid REFERENCES org.location(id),
  country_code char(2) NOT NULL,
  manager_employee_id uuid REFERENCES hr.employee(id),
  start_date date NOT NULL,
  end_date date,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','exited')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (manager_employee_id IS NULL OR manager_employee_id <> id),
  CHECK (end_date IS NULL OR end_date >= start_date)
);
CREATE INDEX IF NOT EXISTS employee_manager_idx ON hr.employee (manager_employee_id);
CREATE INDEX IF NOT EXISTS employee_le_idx ON hr.employee (legal_entity_id, status);

-- iam.user.employee_id was created in 0002 with a note that HR adds the foreign key.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_employee_fk') THEN
    ALTER TABLE iam."user" ADD CONSTRAINT user_employee_fk FOREIGN KEY (employee_id) REFERENCES hr.employee(id);
  END IF;
END $$;

-- RESTRICTED (§13.1): amounts are AES-256-GCM ciphertext (app-level encryption). Readable only with hr.compensation.view.
CREATE TABLE IF NOT EXISTS hr.compensation (
  id uuid PRIMARY KEY,
  employee_id uuid NOT NULL REFERENCES hr.employee(id),
  pay_basis text NOT NULL CHECK (pay_basis IN ('monthly','per_visit','daily')),
  amount_enc bytea NOT NULL,
  currency char(3) NOT NULL,
  effective_from date NOT NULL,
  note varchar(300),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (employee_id, effective_from)
);

CREATE TABLE IF NOT EXISTS hr.employee_bank (
  id uuid PRIMARY KEY,
  employee_id uuid NOT NULL UNIQUE REFERENCES hr.employee(id),
  bank_name varchar(120) NOT NULL,
  account_no_enc bytea NOT NULL,
  ifsc_swift_enc bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE SEQUENCE IF NOT EXISTS hr.trip_seq START 1;
CREATE TABLE IF NOT EXISTS hr.trip (
  id uuid PRIMARY KEY,
  trip_no varchar(20) NOT NULL UNIQUE,
  employee_id uuid NOT NULL REFERENCES hr.employee(id),
  purpose varchar(300) NOT NULL,
  destination_country char(2) NOT NULL,
  destination_city varchar(120) NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  allowance_amount numeric(18,4) NOT NULL CHECK (allowance_amount >= 0),
  currency char(3) NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','rejected','cancelled','closed')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  approved_by uuid REFERENCES iam."user"(id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (end_date >= start_date)
);
CREATE INDEX IF NOT EXISTS trip_employee_idx ON hr.trip (employee_id, start_date);

CREATE TABLE IF NOT EXISTS hr.allowance_topup (
  id uuid PRIMARY KEY,
  trip_id uuid NOT NULL REFERENCES hr.trip(id),
  amount numeric(18,4) NOT NULL CHECK (amount > 0),
  reason varchar(500) NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  approval_request_id uuid REFERENCES wf.approval_request(id),   -- ALLOWANCE_TOPUP, Founder only [OWN DQ 10.9]
  decided_by uuid REFERENCES iam."user"(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS allowance_topup_trip_idx ON hr.allowance_topup (trip_id, status);

CREATE SEQUENCE IF NOT EXISTS hr.expense_claim_seq START 1;
CREATE TABLE IF NOT EXISTS hr.expense_claim (
  id uuid PRIMARY KEY,
  claim_no varchar(20) NOT NULL UNIQUE,
  employee_id uuid NOT NULL REFERENCES hr.employee(id),
  trip_id uuid REFERENCES hr.trip(id),
  claim_date date NOT NULL,
  base_currency char(3) NOT NULL,
  total_base numeric(18,4) NOT NULL DEFAULT 0,
  -- Trip claims: the part of the trip's claimed total (in base) above allowance + approved top-ups at submission.
  -- Non-zero routes the claim through EXPENSE_CLAIM_OVER_ALLOWANCE (manager, then Founder) [OWN DQ 10.9, AC-16].
  over_allowance_base numeric(18,4) NOT NULL DEFAULT 0 CHECK (over_allowance_base >= 0),
  description varchar(500),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','submitted','manager_approved','rejected','included_in_payroll','paid')),
  approval_request_id uuid REFERENCES wf.approval_request(id),   -- [OWN DQ 10.7]
  submitted_at timestamptz,
  approved_by uuid REFERENCES iam."user"(id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS expense_claim_employee_idx ON hr.expense_claim (employee_id, status);
CREATE INDEX IF NOT EXISTS expense_claim_trip_idx ON hr.expense_claim (trip_id) WHERE trip_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS hr.expense_line (
  id uuid PRIMARY KEY,
  claim_id uuid NOT NULL REFERENCES hr.expense_claim(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('travel','hotel','meals','local_conveyance')),
  spend_date date NOT NULL,
  description varchar(300),
  amount numeric(18,4) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL,
  fx_rate_claim_date numeric(18,8) NOT NULL,   -- [OWN DQ 10.11]
  amount_base numeric(18,4) NOT NULL,
  receipt_file_id uuid REFERENCES doc.file_object(id),   -- required per OD-13
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS expense_line_claim_idx ON hr.expense_line (claim_id);

-- Module settings. receipt_required_above: a line whose base amount is above this needs a receipt.
-- [ASM OD-13] default 0 = a receipt photo on every line; the threshold is configurable.
CREATE TABLE IF NOT EXISTS hr.setting (
  key varchar(60) PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid
);
INSERT INTO hr.setting (key, value) VALUES ('receipt_required_above', '"0"') ON CONFLICT (key) DO NOTHING;

-- Approval policies. EXPENSE_CLAIM and ALLOWANCE_TOPUP are seeded in 0003. Added here [ARCH]:
-- TRIP_APPROVAL: the line manager approves a trip (§6.14 "M->>HRM: approve trip").
-- TRIP_APPROVAL_FOUNDER: the Founder's own trips go to the Finance Controller, mirroring the claim rule.
-- EXPENSE_CLAIM_FOUNDER: the Founder's own claims are approved by the Finance Controller (§4.17(c), §11.4).
-- EXPENSE_CLAIM_OVER_ALLOWANCE: a trip claim above allowance + approved top-ups needs the manager and then the
-- Founder (§4.17(c) "unless the excess is approved by the Founder", AC-16).
INSERT INTO wf.approval_policy (id, code, doc_type, description, condition_json, priority, active) VALUES
  (public.enzi_seed_uuid('pol:TRIP_APPROVAL'), 'TRIP_APPROVAL', 'TRIP', 'Trips (line manager, W11)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:TRIP_APPROVAL_FOUNDER'), 'TRIP_APPROVAL_FOUNDER', 'TRIP', 'The Founder''s own trips (Finance Controller)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:EXPENSE_CLAIM_FOUNDER'), 'EXPENSE_CLAIM_FOUNDER', 'EXPENSE_CLAIM', 'The Founder''s own expense claims (Finance Controller, §11.4)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:EXPENSE_CLAIM_OVER_ALLOWANCE'), 'EXPENSE_CLAIM_OVER_ALLOWANCE', 'EXPENSE_CLAIM', 'Trip claims above allowance + top-ups (manager, then Founder, AC-16)', '{}', 100, true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO wf.approval_policy_step (id, policy_id, step_no, approver_role_id, timeout_hours)
SELECT public.enzi_seed_uuid('step:' || p.code || ':' || s.step_no), p.id, s.step_no, r.id, s.timeout_hours
FROM (VALUES
  ('TRIP_APPROVAL', 1, 'LINE_MANAGER', 48),
  ('TRIP_APPROVAL_FOUNDER', 1, 'FINANCE_CONTROLLER', 48),
  ('EXPENSE_CLAIM_FOUNDER', 1, 'FINANCE_CONTROLLER', 72),
  ('EXPENSE_CLAIM_OVER_ALLOWANCE', 1, 'LINE_MANAGER', 72),
  ('EXPENSE_CLAIM_OVER_ALLOWANCE', 2, 'FOUNDER', 72)
) AS s(policy, step_no, role, timeout_hours)
JOIN wf.approval_policy p ON p.code = s.policy
JOIN iam.role r ON r.code = s.role
ON CONFLICT (policy_id, step_no) DO NOTHING;

-- Permissions (§11.3 "Employees", "Compensation, bank, payroll results", "Trips and allowance top-ups", "Expense claims").
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:hr.employee.view'), 'hr.employee.view', 'View employees (non-restricted fields)', false),
  (public.enzi_seed_uuid('perm:hr.employee.manage'), 'hr.employee.manage', 'Create and modify employees', false),
  (public.enzi_seed_uuid('perm:hr.employee.export'), 'hr.employee.export', 'Export the employee list', false),
  (public.enzi_seed_uuid('perm:hr.compensation.view'), 'hr.compensation.view', 'View compensation and bank details (RESTRICTED)', true),
  (public.enzi_seed_uuid('perm:hr.compensation.manage'), 'hr.compensation.manage', 'Record compensation and bank details (RESTRICTED)', true),
  (public.enzi_seed_uuid('perm:hr.trip.view'), 'hr.trip.view', 'View all trips and allowance top-ups', false),
  (public.enzi_seed_uuid('perm:hr.expense.view'), 'hr.expense.view', 'View all expense claims', false),
  (public.enzi_seed_uuid('perm:hr.self.use'), 'hr.self.use', 'Own trips, top-up requests and claims; team view for managers', false),
  (public.enzi_seed_uuid('perm:hr.setting.manage'), 'hr.setting.manage', 'Maintain HR settings (receipt threshold)', false)
ON CONFLICT (code) DO NOTHING;

-- Every staff member is an employee: self-service for every role.
SELECT public.enzi_grant(code, ARRAY['hr.self.use']) FROM iam.role;
SELECT public.enzi_grant('FOUNDER', ARRAY['hr.employee.view','hr.employee.export','hr.compensation.view',
  'hr.trip.view','hr.expense.view']);
SELECT public.enzi_grant('HR_MANAGER', ARRAY['hr.employee.view','hr.employee.manage','hr.employee.export',
  'hr.compensation.view','hr.compensation.manage','hr.trip.view','hr.expense.view','hr.setting.manage','doc.file.upload']);
SELECT public.enzi_grant('FINANCE_CONTROLLER', ARRAY['hr.trip.view','hr.expense.view']);
SELECT public.enzi_grant('AP_ACCOUNTANT', ARRAY['hr.trip.view','hr.expense.view']);
SELECT public.enzi_grant('IT_ADMIN', ARRAY['hr.employee.view']);
