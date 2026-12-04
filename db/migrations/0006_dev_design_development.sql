-- 0006 DEV: Design & Development (spec §4.3, §5.6, §6.2 W1, §11.3).
-- Tech packs (versioned), measurement specs (POM x size with per-POM tolerance), style BOM, samples and the
-- two-party (designer + founder) bulk-approval gate.

CREATE TABLE IF NOT EXISTS dev.tech_pack (
  id uuid PRIMARY KEY,
  style_id uuid NOT NULL REFERENCES pim.style(id),
  version_no smallint NOT NULL CHECK (version_no > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','released','superseded')),
  based_on_id uuid REFERENCES dev.tech_pack(id),
  notes text,
  released_at timestamptz,
  released_by uuid REFERENCES iam."user"(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (style_id, version_no),
  CHECK (status = 'draft' OR released_at IS NOT NULL)
);
-- Only one released version per style (§5.6).
CREATE UNIQUE INDEX IF NOT EXISTS tech_pack_one_released ON dev.tech_pack (style_id) WHERE status = 'released';
-- At most one open draft per style keeps "the next version" unambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS tech_pack_one_draft ON dev.tech_pack (style_id) WHERE status = 'draft';

CREATE TABLE IF NOT EXISTS dev.measurement_point (
  id uuid PRIMARY KEY,
  tech_pack_id uuid NOT NULL REFERENCES dev.tech_pack(id) ON DELETE CASCADE,
  pom_code varchar(20) NOT NULL CHECK (pom_code ~ '^[A-Z0-9][A-Z0-9_]*$'),
  description varchar(200) NOT NULL,
  tolerance_minus_cm numeric(6,2) NOT NULL CHECK (tolerance_minus_cm >= 0),
  tolerance_plus_cm numeric(6,2) NOT NULL CHECK (tolerance_plus_cm >= 0),
  sort_order smallint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (tech_pack_id, pom_code)
);

CREATE TABLE IF NOT EXISTS dev.measurement_spec (
  measurement_point_id uuid NOT NULL REFERENCES dev.measurement_point(id) ON DELETE CASCADE,
  size_id uuid NOT NULL REFERENCES pim.size(id),  -- the service checks the size belongs to the style's scale
  value_cm numeric(7,2) NOT NULL CHECK (value_cm > 0),
  PRIMARY KEY (measurement_point_id, size_id)
);

CREATE TABLE IF NOT EXISTS dev.bom_line (
  id uuid PRIMARY KEY,
  tech_pack_id uuid NOT NULL REFERENCES dev.tech_pack(id) ON DELETE CASCADE,
  style_colour_id uuid REFERENCES pim.style_colour(id),  -- null = all colours
  material_id uuid NOT NULL REFERENCES pim.material(id),
  placement varchar(80),
  consumption_per_unit numeric(14,4) CHECK (consumption_per_unit IS NULL OR consumption_per_unit > 0),  -- nullable until OD-33
  uom varchar(10) REFERENCES org.uom(code),
  wastage_pct numeric(7,4) CHECK (wastage_pct IS NULL OR (wastage_pct >= 0 AND wastage_pct < 100)),  -- DQ 4.2 not decided
  supplied_by text CHECK (supplied_by IS NULL OR supplied_by IN ('enzi','factory')),  -- DQ 1.4
  sort_order smallint NOT NULL DEFAULT 0,
  notes varchar(300),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS bom_line_tech_pack_idx ON dev.bom_line (tech_pack_id);

CREATE SEQUENCE IF NOT EXISTS dev.sample_seq START 1;

CREATE TABLE IF NOT EXISTS dev.sample (
  id uuid PRIMARY KEY,
  sample_no varchar(30) NOT NULL UNIQUE,
  style_colour_id uuid NOT NULL REFERENCES pim.style_colour(id),
  supplier_id uuid NOT NULL,  -- FK to src.supplier added by the SRC migration
  sample_type text NOT NULL CHECK (sample_type IN ('proto','fit','pre_production')),  -- OD-18
  gates_bulk boolean NOT NULL DEFAULT false,
  tech_pack_id uuid NOT NULL REFERENCES dev.tech_pack(id),  -- version sampled
  revision_of_sample_id uuid REFERENCES dev.sample(id),
  quantity smallint NOT NULL DEFAULT 1 CHECK (quantity > 0),
  requested_on date NOT NULL DEFAULT current_date,
  due_on date,
  received_on date,
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','received','under_review','approved','changes_required','rejected')),
  closed_at timestamptz,
  instructions text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (due_on IS NULL OR due_on >= requested_on),
  CHECK (status = 'requested' OR received_on IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS sample_style_colour_idx ON dev.sample (style_colour_id);
CREATE INDEX IF NOT EXISTS sample_status_idx ON dev.sample (status);

-- Latest review per role (§5.6); earlier decisions are kept in the audit trail.
CREATE TABLE IF NOT EXISTS dev.sample_review (
  id uuid PRIMARY KEY,
  sample_id uuid NOT NULL REFERENCES dev.sample(id),
  reviewer_role text NOT NULL CHECK (reviewer_role IN ('designer','founder')),
  reviewer_id uuid NOT NULL REFERENCES iam."user"(id),
  decision text NOT NULL CHECK (decision IN ('approved','changes_required','rejected')),
  comments text,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (sample_id, reviewer_role),
  CHECK (decision = 'approved' OR (comments IS NOT NULL AND length(btrim(comments)) > 0))
);

-- Free-text comments on a sample (factory notes, fit comments) between reviews.
CREATE TABLE IF NOT EXISTS dev.sample_comment (
  id uuid PRIMARY KEY,
  sample_id uuid NOT NULL REFERENCES dev.sample(id),
  body text NOT NULL CHECK (length(btrim(body)) > 0),
  by_user_id uuid REFERENCES iam."user"(id),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sample_comment_idx ON dev.sample_comment (sample_id, at);

-- The FK promised by 0004 (pim.style_colour.bulk_approval_sample_id -> dev.sample).
ALTER TABLE pim.style_colour DROP CONSTRAINT IF EXISTS style_colour_bulk_approval_sample_fk;
ALTER TABLE pim.style_colour ADD CONSTRAINT style_colour_bulk_approval_sample_fk
  FOREIGN KEY (bulk_approval_sample_id) REFERENCES dev.sample(id);

-- ---------- permissions and grants (§4.3 (f), §11.3 "Tech packs, measurement specs" and "Sample reviews") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:dev.techpack.view'), 'dev.techpack.view', 'View tech packs, measurement specs and BOMs', false),
  (public.enzi_seed_uuid('perm:dev.techpack.manage'), 'dev.techpack.manage', 'Create and edit tech packs, measurements and BOMs', false),
  (public.enzi_seed_uuid('perm:dev.techpack.release'), 'dev.techpack.release', 'Release a tech pack version', false),
  (public.enzi_seed_uuid('perm:dev.sample.view'), 'dev.sample.view', 'View samples and reviews', false),
  (public.enzi_seed_uuid('perm:dev.sample.manage'), 'dev.sample.manage', 'Create, edit and receive samples', false),
  (public.enzi_seed_uuid('perm:dev.sample.request'), 'dev.sample.request', 'Request samples from factories', false),
  (public.enzi_seed_uuid('perm:dev.sample.review.designer'), 'dev.sample.review.designer', 'Make the designer sample review', false),
  (public.enzi_seed_uuid('perm:dev.sample.review.founder'), 'dev.sample.review.founder', 'Make the founder sample review', true),
  (public.enzi_seed_uuid('perm:dev.bulk_approval.revoke'), 'dev.bulk_approval.revoke', 'Revoke the bulk approval of a style colour', true)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant(code, ARRAY['dev.techpack.view','dev.sample.view'])
FROM iam.role WHERE code IN ('FOUNDER','DESIGNER','MERCHANDISER','SOURCING_MANAGER','SOURCING_LEAD','PRODUCTION_COORDINATOR',
  'QC_INSPECTOR','QC_MANAGER');
SELECT public.enzi_grant('DESIGNER', ARRAY['dev.techpack.manage','dev.techpack.release','dev.sample.manage',
  'dev.sample.request','dev.sample.review.designer']);
SELECT public.enzi_grant('FOUNDER', ARRAY['dev.sample.review.founder','dev.bulk_approval.revoke']);
SELECT public.enzi_grant('SOURCING_MANAGER', ARRAY['dev.sample.request']);
SELECT public.enzi_grant('SOURCING_LEAD', ARRAY['dev.sample.request']);
