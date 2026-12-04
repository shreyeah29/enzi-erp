-- 0022 HR attendance and payroll inputs (spec §4.17, §5.20, §6.14 W11, §13.1; OD-12, OD-43).
-- Shifts and weekly offs as policy tables [ASM OD-43], holidays, attendance punches from the Field app, the Store PWA,
-- biometric import and HR manual entry, punch corrections that keep both times (AC-46), derived attendance days, and
-- monthly payroll periods whose locked inputs are exported to an external payroll provider [ASM OD-12].
-- Per-visit engagements (per_visit_fee inputs) are not built here; the input type is reserved.

-- ---------- policy tables [ASM OD-43] ----------
-- Day shifts only: a punch belongs to the calendar day (employing entity's time zone) on which it happened.
CREATE TABLE IF NOT EXISTS hr.shift (
  id uuid PRIMARY KEY,
  code varchar(20) NOT NULL UNIQUE,
  name varchar(80) NOT NULL,
  start_time time NOT NULL,
  end_time time NOT NULL,
  break_minutes integer NOT NULL DEFAULT 0 CHECK (break_minutes >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (end_time > start_time)
);

-- Roster: an employee's shift and weekly-off days from a date (0 = Sunday … 6 = Saturday).
CREATE TABLE IF NOT EXISTS hr.shift_assignment (
  id uuid PRIMARY KEY,
  employee_id uuid NOT NULL REFERENCES hr.employee(id),
  shift_id uuid NOT NULL REFERENCES hr.shift(id),
  effective_from date NOT NULL,
  weekly_off_days smallint[] NOT NULL DEFAULT '{0}',
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (employee_id, effective_from),
  CHECK (weekly_off_days <@ ARRAY[0,1,2,3,4,5,6]::smallint[])
);

-- Holidays per legal entity; location_id NULL = every location of the entity.
CREATE TABLE IF NOT EXISTS hr.holiday (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  location_id uuid REFERENCES org.location(id),
  holiday_date date NOT NULL,
  name varchar(120) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS holiday_uq
  ON hr.holiday (legal_entity_id, coalesce(location_id, '00000000-0000-0000-0000-000000000000'::uuid), holiday_date);

-- ---------- punches and corrections ----------
CREATE TABLE IF NOT EXISTS hr.attendance_punch (
  id uuid PRIMARY KEY,
  employee_id uuid NOT NULL REFERENCES hr.employee(id),
  punched_at timestamptz NOT NULL,
  direction text NOT NULL CHECK (direction IN ('in','out')),
  method text NOT NULL CHECK (method IN ('biometric','app','manual')),   -- OD-43
  source text NOT NULL DEFAULT 'field' CHECK (source IN ('field','store','device_import','hr','correction')),
  location_id uuid REFERENCES org.location(id),
  geo_lat numeric(9,6),     -- spec "geo point", stored as two columns
  geo_lng numeric(9,6),
  device_ref varchar(80),
  note varchar(300),
  is_superseded boolean NOT NULL DEFAULT false,   -- never deleted [OWN DQ 10.8]
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS attendance_punch_emp_idx ON hr.attendance_punch (employee_id, punched_at);
-- Re-importing the same device file is harmless.
CREATE UNIQUE INDEX IF NOT EXISTS attendance_punch_dedupe_uq
  ON hr.attendance_punch (employee_id, punched_at, direction, method) WHERE NOT is_superseded;

-- A correction keeps the original time (from the superseded punch) and the corrected time (a new punch). For a missing
-- punch, punch_id and original_time are NULL (AC-46).
CREATE TABLE IF NOT EXISTS hr.punch_correction (
  id uuid PRIMARY KEY,
  employee_id uuid NOT NULL REFERENCES hr.employee(id),
  punch_id uuid REFERENCES hr.attendance_punch(id),
  corrected_punch_id uuid NOT NULL REFERENCES hr.attendance_punch(id),
  work_date date NOT NULL,
  direction text NOT NULL CHECK (direction IN ('in','out')),
  original_time timestamptz,
  corrected_time timestamptz NOT NULL,
  reason varchar(500) NOT NULL,
  corrected_by uuid NOT NULL REFERENCES iam."user"(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((punch_id IS NULL) = (original_time IS NULL))
);
CREATE INDEX IF NOT EXISTS punch_correction_emp_idx ON hr.punch_correction (employee_id, work_date);

-- Derived daily attendance (rebuilt from effective punches, shifts, weekly offs and holidays).
CREATE TABLE IF NOT EXISTS hr.attendance_day (
  id uuid PRIMARY KEY,
  employee_id uuid NOT NULL REFERENCES hr.employee(id),
  work_date date NOT NULL,
  first_in timestamptz,
  last_out timestamptz,
  worked_minutes integer NOT NULL DEFAULT 0,
  overtime_minutes integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('present','absent','weekly_off','holiday','incomplete')),
  shift_id uuid REFERENCES hr.shift(id),
  derived_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (employee_id, work_date)
);

-- ---------- payroll periods [ASM OD-12: external provider fed by ENZI] ----------
CREATE TABLE IF NOT EXISTS hr.payroll_period (
  id uuid PRIMARY KEY,
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  period_month date NOT NULL CHECK (extract(day FROM period_month) = 1),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','inputs_locked','exported','results_imported','posted')),
  inputs_locked_at timestamptz,
  inputs_locked_by uuid REFERENCES iam."user"(id),
  exported_at timestamptz,
  export_file_id uuid REFERENCES doc.file_object(id),
  results_imported_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (legal_entity_id, period_month)
);

CREATE TABLE IF NOT EXISTS hr.payroll_input (
  id uuid PRIMARY KEY,
  period_id uuid NOT NULL REFERENCES hr.payroll_period(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES hr.employee(id),
  input_type text NOT NULL
    CHECK (input_type IN ('days_worked','overtime_minutes','reimbursement','allowance','per_visit_fee')),
  amount_or_qty numeric(18,4) NOT NULL,
  currency char(3),                  -- money inputs, in the entity's functional currency
  source_type varchar(40),
  source_id uuid,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((input_type IN ('reimbursement','allowance','per_visit_fee')) = (currency IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS payroll_input_period_idx ON hr.payroll_input (period_id, employee_id);
-- A claim, trip or top-up is paid through payroll once.
CREATE UNIQUE INDEX IF NOT EXISTS payroll_input_source_uq
  ON hr.payroll_input (source_type, source_id) WHERE source_id IS NOT NULL;

-- RESTRICTED (§13.1): amounts are AES-256-GCM ciphertext, like hr.compensation.
CREATE TABLE IF NOT EXISTS hr.payroll_result (
  id uuid PRIMARY KEY,
  period_id uuid NOT NULL REFERENCES hr.payroll_period(id),
  employee_id uuid NOT NULL REFERENCES hr.employee(id),
  gross_enc bytea NOT NULL,
  net_enc bytea NOT NULL,
  employer_cost_enc bytea NOT NULL,
  currency char(3) NOT NULL,
  provider_ref varchar(80),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (period_id, employee_id)
);

-- ---------- permissions (§11.3 "Attendance and punch corrections", "Compensation, bank, payroll results") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:hr.attendance.view'), 'hr.attendance.view', 'View all attendance, punches and corrections', false),
  (public.enzi_seed_uuid('perm:hr.attendance.manage'), 'hr.attendance.manage', 'Shifts, rosters, holidays, manual punches and device imports', false),
  (public.enzi_seed_uuid('perm:hr.attendance.correct'), 'hr.attendance.correct', 'Correct punches (both times kept)', false),
  (public.enzi_seed_uuid('perm:hr.payroll.manage'), 'hr.payroll.manage', 'Open payroll periods, lock inputs, import results (RESTRICTED)', true)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant('FOUNDER', ARRAY['hr.attendance.view']);
SELECT public.enzi_grant('HR_MANAGER', ARRAY['hr.attendance.view','hr.attendance.manage','hr.attendance.correct',
  'hr.payroll.manage']);
