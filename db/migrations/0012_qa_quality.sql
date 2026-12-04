-- 0012 QA Quality Assurance (spec §4.5, §5.8, §6.3 W2/W3, §8.2, §8.4, §11).
-- ISO 2859-1 reference tables, sampling plans with lot-size bands, defect catalogue, inspections against PO lines,
-- defects, measurements against the released tech pack, release of quantity and failure disposition.

-- ---------- ISO 2859-1 reference tables (single sampling, normal inspection) ----------
-- Table I: sample size code letters by lot size and inspection level.
CREATE TABLE IF NOT EXISTS qa.iso_code_letter (
  inspection_level text NOT NULL CHECK (inspection_level IN ('S-1','S-2','S-3','S-4','I','II','III')),
  lot_min integer NOT NULL CHECK (lot_min >= 2),
  lot_max integer CHECK (lot_max IS NULL OR lot_max >= lot_min),
  code_letter char(1) NOT NULL,
  PRIMARY KEY (inspection_level, lot_min)
);

-- Table II-A: per code letter and AQL, the sample size and Ac/Re after following the table's arrows
-- (an arrow means "use the first plan below / above"; `nominal_sample_size` is the letter's own sample size).
CREATE TABLE IF NOT EXISTS qa.iso_single_normal (
  aql numeric(5,2) NOT NULL,
  code_letter char(1) NOT NULL,
  nominal_sample_size integer NOT NULL,
  sample_size integer NOT NULL CHECK (sample_size > 0),
  accept_no integer NOT NULL CHECK (accept_no >= 0),
  reject_no integer NOT NULL,
  arrow text CHECK (arrow IN ('up','down')),
  PRIMARY KEY (aql, code_letter),
  CHECK (reject_no = accept_no + 1)
);

WITH ranges(i, lot_min, lot_max) AS (
  VALUES (1,2,8),(2,9,15),(3,16,25),(4,26,50),(5,51,90),(6,91,150),(7,151,280),(8,281,500),(9,501,1200),
         (10,1201,3200),(11,3201,10000),(12,10001,35000),(13,35001,150000),(14,150001,500000),(15,500001,NULL::int)
), levels(lvl, letters) AS (
  VALUES ('S-1','AAAABBBBCCCCDDD'),('S-2','AAABBBCCCDDDEEE'),('S-3','AABBCCDDEEFFGGH'),('S-4','AABCCDEEFGGHJJK'),
         ('I','AABCCDEFGHJKLMN'),('II','ABCDEFGHJKLMNPQ'),('III','BCDEFGHJKLMNPQR')
)
INSERT INTO qa.iso_code_letter (inspection_level, lot_min, lot_max, code_letter)
SELECT l.lvl, r.lot_min, r.lot_max, substr(l.letters, r.i, 1) FROM levels l CROSS JOIN ranges r
ON CONFLICT DO NOTHING;

-- Each AQL column of Table II-A has the same shape, shifted by one letter per AQL step: "↓" above the first 0/1 plan,
-- then 0/1, "↑", "↓", then 1/2, 2/3, 3/4, 5/6, 7/8, 10/11, 14/15, 21/22, then "↑" to the end.
-- `k` is the 0-based letter index of the 0/1 plan (AQL 6.5 at A, 4.0 at B, 2.5 at C, 1.5 at D, 1.0 at E, 0.65 at F).
WITH letters(i, letter, n) AS (
  VALUES (0,'A',2),(1,'B',3),(2,'C',5),(3,'D',8),(4,'E',13),(5,'F',20),(6,'G',32),(7,'H',50),(8,'J',80),(9,'K',125),
         (10,'L',200),(11,'M',315),(12,'N',500),(13,'P',800),(14,'Q',1250),(15,'R',2000)
), aqls(aql, k) AS (
  VALUES (0.65,5),(1.0,4),(1.5,3),(2.5,2),(4.0,1),(6.5,0)
), acs(j, ac) AS (
  VALUES (0,1),(1,2),(2,3),(3,5),(4,7),(5,10),(6,14),(7,21)
), plan AS (
  SELECT a.aql, l.i, l.letter, l.n,
    CASE WHEN l.i < a.k THEN a.k WHEN l.i <= a.k + 1 THEN a.k WHEN l.i = a.k + 2 THEN a.k + 3
         WHEN l.i <= a.k + 10 THEN l.i ELSE a.k + 10 END AS src,
    CASE WHEN l.i <= a.k + 1 THEN NULL WHEN l.i = a.k + 2 THEN 0 WHEN l.i <= a.k + 10 THEN l.i - a.k - 3 ELSE 7 END AS j,
    CASE WHEN l.i < a.k THEN 'down' WHEN l.i = a.k THEN NULL WHEN l.i = a.k + 1 THEN 'up' WHEN l.i = a.k + 2 THEN 'down'
         WHEN l.i <= a.k + 10 THEN NULL ELSE 'up' END AS arrow
  FROM aqls a CROSS JOIN letters l
)
INSERT INTO qa.iso_single_normal (aql, code_letter, nominal_sample_size, sample_size, accept_no, reject_no, arrow)
SELECT p.aql, p.letter, p.n, s.n, coalesce(c.ac, 0), coalesce(c.ac, 0) + 1, p.arrow
FROM plan p JOIN letters s ON s.i = p.src LEFT JOIN acs c ON c.j = p.j
ON CONFLICT DO NOTHING;

-- ---------- sampling plans ----------
CREATE TABLE IF NOT EXISTS qa.sampling_plan (
  id uuid PRIMARY KEY,
  code varchar(30) NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]*$'),
  name varchar(200) NOT NULL,
  aql numeric(5,2) NOT NULL,              -- major defects (DQ 3.2: 4.0)
  aql_minor numeric(5,2) NOT NULL,        -- minor defects (OD-36: per the AQL 4.0 table)
  inspection_level text NOT NULL CHECK (inspection_level IN ('S-1','S-2','S-3','S-4','I','II','III')),
  sampling_scheme text NOT NULL DEFAULT 'single' CHECK (sampling_scheme = 'single'),
  severity text NOT NULL DEFAULT 'normal' CHECK (severity = 'normal'),
  accept_critical integer NOT NULL DEFAULT 0 CHECK (accept_critical >= 0),
  is_default boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS sampling_plan_one_default ON qa.sampling_plan (is_default) WHERE is_default;

CREATE TABLE IF NOT EXISTS qa.sampling_plan_band (
  id uuid PRIMARY KEY,
  plan_id uuid NOT NULL REFERENCES qa.sampling_plan(id),
  lot_min integer NOT NULL CHECK (lot_min >= 1),
  lot_max integer CHECK (lot_max IS NULL OR lot_max >= lot_min),
  code_letter char(1) NOT NULL,
  sample_size integer NOT NULL CHECK (sample_size > 0),
  accept_major integer NOT NULL, reject_major integer NOT NULL,
  accept_minor integer NOT NULL, reject_minor integer NOT NULL,
  accept_critical integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (reject_major > accept_major AND reject_minor > accept_minor),
  EXCLUDE USING gist (plan_id WITH =, int4range(lot_min, lot_max, '[]') WITH &&)
);

-- Seed: AQL 4.0, General Inspection Level II, single sampling, normal severity [OWN DQ 3.2] + [ASM OD-08];
-- critical 0, major and minor per the AQL 4.0 table [ASM OD-36]. The first band starts at 1 unit.
INSERT INTO qa.sampling_plan (id, code, name, aql, aql_minor, inspection_level, accept_critical, is_default) VALUES
  (public.enzi_seed_uuid('qa_plan:AQL4_GII_NORMAL'), 'AQL4_GII_NORMAL', 'AQL 4.0, General II, single, normal', 4.0, 4.0, 'II', 0, true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO qa.sampling_plan_band (id, plan_id, lot_min, lot_max, code_letter, sample_size, accept_major, reject_major,
                                   accept_minor, reject_minor, accept_critical)
SELECT public.enzi_seed_uuid('qa_band:AQL4_GII_NORMAL:' || c.lot_min), p.id,
       CASE WHEN c.lot_min = 2 THEN 1 ELSE c.lot_min END, c.lot_max, c.code_letter,
       greatest(ma.sample_size, mi.sample_size), ma.accept_no, ma.reject_no, mi.accept_no, mi.reject_no, p.accept_critical
FROM qa.sampling_plan p
JOIN qa.iso_code_letter c ON c.inspection_level = p.inspection_level
JOIN qa.iso_single_normal ma ON ma.aql = p.aql AND ma.code_letter = c.code_letter
JOIN qa.iso_single_normal mi ON mi.aql = p.aql_minor AND mi.code_letter = c.code_letter
WHERE p.code = 'AQL4_GII_NORMAL'
ON CONFLICT (id) DO NOTHING;

-- ---------- defect catalogue (codes are reason codes in domain `defect`) ----------
CREATE TABLE IF NOT EXISTS qa.defect_type (
  id uuid PRIMARY KEY,
  code varchar(20) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  default_class text NOT NULL CHECK (default_class IN ('minor','major','critical')),
  reason_code_id uuid NOT NULL REFERENCES org.reason_code(id),
  is_measurement boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS defect_type_one_measurement ON qa.defect_type (is_measurement) WHERE is_measurement;

CREATE TEMP TABLE qa_defect_seed (code, name, cls, meas) ON COMMIT DROP AS
  VALUES ('MEASUREMENT', 'Measurement out of tolerance', 'major', true),
         ('HOLE', 'Hole, cut or tear', 'major', false),
         ('OPEN_SEAM', 'Open or broken seam', 'major', false),
         ('SKIP_STITCH', 'Skipped or uneven stitching', 'minor', false),
         ('LOOSE_THREAD', 'Untrimmed or loose thread', 'minor', false),
         ('STAIN', 'Stain or soiling', 'major', false),
         ('SHADE_VAR', 'Shade variation within garment or lot', 'major', false),
         ('FABRIC_FLAW', 'Fabric flaw (slub, knot, pilling)', 'minor', false),
         ('PRINT_DEFECT', 'Print or heat-transfer defect', 'major', false),
         ('WRONG_LABEL', 'Wrong or missing care, size or brand label', 'major', false),
         ('TRIM_DEFECT', 'Broken or missing trim, zip or drawcord', 'major', false),
         ('PACKING', 'Packing or folding not to standard', 'minor', false),
         ('SHARP_OBJECT', 'Needle, pin or sharp object found', 'critical', false),
         ('ODOUR_MOULD', 'Odour or mould', 'critical', false);

INSERT INTO org.reason_code (id, domain, code, description, requires_note)
SELECT public.enzi_seed_uuid('rc:defect:' || code), 'defect', code, name, false FROM qa_defect_seed
ON CONFLICT (domain, code) DO NOTHING;

INSERT INTO qa.defect_type (id, code, name, default_class, reason_code_id, is_measurement)
SELECT public.enzi_seed_uuid('qa_defect:' || d.code), d.code, d.name, d.cls, rc.id, d.meas
FROM qa_defect_seed d JOIN org.reason_code rc ON rc.domain = 'defect' AND rc.code = d.code
ON CONFLICT (code) DO NOTHING;

-- ---------- inspections ----------
CREATE SEQUENCE IF NOT EXISTS qa.inspection_seq;

CREATE TABLE IF NOT EXISTS qa.inspection (
  id uuid PRIMARY KEY,
  inspection_no varchar(30) NOT NULL UNIQUE,
  inspection_type text NOT NULL CHECK (inspection_type IN ('material','inline','final','receipt','re_inspection')),
  parent_inspection_id uuid REFERENCES qa.inspection(id),
  root_inspection_type text NOT NULL CHECK (root_inspection_type IN ('material','inline','final','receipt')),
  po_id uuid NOT NULL REFERENCES src.purchase_order(id),
  supplier_id uuid NOT NULL REFERENCES src.supplier(id),
  legal_entity_id uuid NOT NULL REFERENCES org.legal_entity(id),
  location_id uuid REFERENCES org.location(id),
  actual_production_site varchar(200),
  inspector_user_id uuid NOT NULL REFERENCES iam."user"(id),
  inspector_kind text NOT NULL DEFAULT 'enzi_staff' CHECK (inspector_kind IN ('enzi_staff','per_visit','agency')),
  sampling_plan_id uuid NOT NULL REFERENCES qa.sampling_plan(id),
  lot_qty integer NOT NULL CHECK (lot_qty > 0),
  code_letter char(1) NOT NULL,
  sample_size integer NOT NULL CHECK (sample_size > 0),
  sample_inspected integer CHECK (sample_inspected IS NULL OR sample_inspected >= sample_size),
  accept_critical integer NOT NULL, accept_major integer NOT NULL, reject_major integer NOT NULL,
  accept_minor integer NOT NULL, reject_minor integer NOT NULL,
  critical_count integer NOT NULL DEFAULT 0, major_count integer NOT NULL DEFAULT 0, minor_count integer NOT NULL DEFAULT 0,
  measurement_defects integer NOT NULL DEFAULT 0,
  scheduled_on date,
  started_at timestamptz,
  performed_at timestamptz,
  computed_result text NOT NULL DEFAULT 'pending' CHECK (computed_result IN ('pending','pass','fail')),
  result text NOT NULL DEFAULT 'pending' CHECK (result IN ('pending','pass','fail')),
  result_overridden_by uuid REFERENCES iam."user"(id),
  result_overridden_at timestamptz,
  override_reason text,
  released_by uuid REFERENCES iam."user"(id),
  released_at timestamptz,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','in_progress','submitted','closed','cancelled')),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((inspection_type = 're_inspection') = (parent_inspection_id IS NOT NULL)),
  CHECK (result_overridden_by IS NULL OR override_reason IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS inspection_po_idx ON qa.inspection (po_id);
CREATE INDEX IF NOT EXISTS inspection_inspector_idx ON qa.inspection (inspector_user_id, status);
CREATE INDEX IF NOT EXISTS inspection_parent_idx ON qa.inspection (parent_inspection_id);
CREATE INDEX IF NOT EXISTS inspection_supplier_idx ON qa.inspection (supplier_id, performed_at);

CREATE TABLE IF NOT EXISTS qa.inspection_lot (
  id uuid PRIMARY KEY,
  inspection_id uuid NOT NULL REFERENCES qa.inspection(id),
  po_line_id uuid NOT NULL REFERENCES src.po_line(id),
  sku_id uuid REFERENCES pim.sku(id),
  style_id uuid REFERENCES pim.style(id),
  size_id uuid REFERENCES pim.size(id),
  tech_pack_id uuid REFERENCES dev.tech_pack(id),
  lot_qty integer NOT NULL CHECK (lot_qty > 0),
  released_qty integer NOT NULL DEFAULT 0 CHECK (released_qty >= 0 AND released_qty <= lot_qty),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (inspection_id, po_line_id)
);
CREATE INDEX IF NOT EXISTS inspection_lot_po_line_idx ON qa.inspection_lot (po_line_id);

CREATE TABLE IF NOT EXISTS qa.defect_record (
  id uuid PRIMARY KEY,
  inspection_id uuid NOT NULL REFERENCES qa.inspection(id),
  defect_type_id uuid NOT NULL REFERENCES qa.defect_type(id),
  defect_class text NOT NULL CHECK (defect_class IN ('minor','major','critical')),
  qty integer NOT NULL CHECK (qty > 0),
  po_line_id uuid REFERENCES src.po_line(id),
  sku_id uuid REFERENCES pim.sku(id),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS defect_record_inspection_idx ON qa.defect_record (inspection_id);
CREATE INDEX IF NOT EXISTS defect_record_type_idx ON qa.defect_record (defect_type_id);

-- One row per piece, point of measure and inspection; spec and tolerances are copied from the PO line's released
-- tech-pack version when the measurement is recorded, so later tech-pack versions do not change the verdict.
CREATE TABLE IF NOT EXISTS qa.measurement_result (
  id uuid PRIMARY KEY,
  inspection_id uuid NOT NULL REFERENCES qa.inspection(id),
  po_line_id uuid NOT NULL REFERENCES src.po_line(id),
  tech_pack_id uuid NOT NULL REFERENCES dev.tech_pack(id),
  size_id uuid NOT NULL REFERENCES pim.size(id),
  piece_no smallint NOT NULL CHECK (piece_no > 0),
  pom_code varchar(30) NOT NULL,
  spec_cm numeric(8,2) NOT NULL,
  tolerance_minus_cm numeric(6,2) NOT NULL CHECK (tolerance_minus_cm >= 0),
  tolerance_plus_cm numeric(6,2) NOT NULL CHECK (tolerance_plus_cm >= 0),
  measured_cm numeric(8,2) NOT NULL,
  deviation_cm numeric(8,2) GENERATED ALWAYS AS (measured_cm - spec_cm) STORED,
  within_tolerance boolean GENERATED ALWAYS AS
    (measured_cm >= spec_cm - tolerance_minus_cm AND measured_cm <= spec_cm + tolerance_plus_cm) STORED,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (inspection_id, po_line_id, piece_no, pom_code)
);

CREATE TABLE IF NOT EXISTS qa.disposition (
  id uuid PRIMARY KEY,
  inspection_id uuid NOT NULL UNIQUE REFERENCES qa.inspection(id),
  outcome text NOT NULL CHECK (outcome IN ('send_back_to_supplier','rework','special_use')),
  status text NOT NULL CHECK (status IN ('decided','pending_approval','approved','rejected')),
  decided_by uuid NOT NULL REFERENCES iam."user"(id),
  decided_at timestamptz NOT NULL DEFAULT now(),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (outcome = 'special_use' OR status = 'decided')
);

-- ---------- permissions and grants (§4.5(f), §11.3 "Inspections, release, disposition") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:qa.setup.view'), 'qa.setup.view', 'View sampling plans and the defect catalogue', false),
  (public.enzi_seed_uuid('perm:qa.setup.manage'), 'qa.setup.manage', 'Maintain sampling plans and the defect catalogue', false),
  (public.enzi_seed_uuid('perm:qa.inspection.view'), 'qa.inspection.view', 'View all inspections and QA reports', false),
  (public.enzi_seed_uuid('perm:qa.inspection.perform'), 'qa.inspection.perform', 'Create, record and submit own inspections', false),
  (public.enzi_seed_uuid('perm:qa.inspection.assign'), 'qa.inspection.assign', 'Plan inspections for other inspectors', false),
  (public.enzi_seed_uuid('perm:qa.inspection.override'), 'qa.inspection.override', 'Override a computed inspection result', true),
  (public.enzi_seed_uuid('perm:qa.inspection.reinspect'), 'qa.inspection.reinspect', 'Re-inspect reworked goods (QC Manager, DQ 3.8)', false),
  (public.enzi_seed_uuid('perm:qa.release'), 'qa.release', 'Release passed quantity for shipment (DQ 3.6)', true),
  (public.enzi_seed_uuid('perm:qa.disposition.decide'), 'qa.disposition.decide', 'Decide the disposition of a failed lot', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant(code, ARRAY['qa.setup.view'])
FROM iam.role WHERE code IN ('FOUNDER','DESIGNER','MERCHANDISER','SOURCING_MANAGER','SOURCING_LEAD','PRODUCTION_COORDINATOR',
                             'QC_INSPECTOR','QC_MANAGER','LOGISTICS_COORDINATOR','WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR',
                             'HO_INVENTORY_CONTROLLER');
SELECT public.enzi_grant(code, ARRAY['qa.inspection.view'])
FROM iam.role WHERE code IN ('FOUNDER','DESIGNER','MERCHANDISER','SOURCING_MANAGER','SOURCING_LEAD','PRODUCTION_COORDINATOR',
                             'QC_MANAGER','LOGISTICS_COORDINATOR','WAREHOUSE_SUPERVISOR','WAREHOUSE_OPERATOR',
                             'HO_INVENTORY_CONTROLLER');
SELECT public.enzi_grant('QC_INSPECTOR', ARRAY['qa.inspection.perform']);
-- Release, re-inspection, override and disposition: QC Manager [ASM OD-35].
SELECT public.enzi_grant('QC_MANAGER', ARRAY['qa.setup.manage','qa.inspection.perform','qa.inspection.assign',
  'qa.inspection.override','qa.inspection.reinspect','qa.release','qa.disposition.decide']);
