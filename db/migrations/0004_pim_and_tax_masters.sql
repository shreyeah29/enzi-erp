-- 0004 PIM (spec §5.5) and the tax masters it depends on (spec §5.19: tax.hsn_code, tax.tax_rate_rule).

-- ---------- tax masters ----------
CREATE TABLE IF NOT EXISTS tax.hsn_code (
  id uuid PRIMARY KEY,
  code varchar(8) NOT NULL UNIQUE CHECK (code ~ '^[0-9]{4,8}$'),
  description varchar(300) NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

-- Garment GST depends on value per piece; thresholds and rates are configuration confirmed by the tax adviser (OD-30).
CREATE TABLE IF NOT EXISTS tax.tax_rate_rule (
  id uuid PRIMARY KEY,
  hsn_code_id uuid NOT NULL REFERENCES tax.hsn_code(id),
  effective_from date NOT NULL,
  effective_to date,
  unit_value_threshold numeric(18,4),
  rate_below_pct numeric(7,4) NOT NULL CHECK (rate_below_pct >= 0 AND rate_below_pct <= 100),
  rate_at_or_above_pct numeric(7,4) CHECK (rate_at_or_above_pct >= 0 AND rate_at_or_above_pct <= 100),
  cess_pct numeric(7,4) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval','approved','rejected','superseded')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK ((unit_value_threshold IS NULL) = (rate_at_or_above_pct IS NULL))
);
CREATE INDEX IF NOT EXISTS tax_rate_rule_hsn_idx ON tax.tax_rate_rule (hsn_code_id, effective_from);
ALTER TABLE tax.tax_rate_rule DROP CONSTRAINT IF EXISTS tax_rate_rule_no_overlap;
ALTER TABLE tax.tax_rate_rule ADD CONSTRAINT tax_rate_rule_no_overlap
  EXCLUDE USING gist (hsn_code_id WITH =, daterange(effective_from, coalesce(effective_to, 'infinity'::date), '[]') WITH &&)
  WHERE (status = 'approved');

-- ---------- range structure ----------
CREATE TABLE IF NOT EXISTS pim.season (
  id uuid PRIMARY KEY,
  code varchar(10) NOT NULL UNIQUE,
  name varchar(80) NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL CHECK (end_date >= start_date),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS pim.collection (
  id uuid PRIMARY KEY,
  season_id uuid NOT NULL REFERENCES pim.season(id),
  code varchar(20) NOT NULL UNIQUE,
  name varchar(120) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS pim.drop_release (
  id uuid PRIMARY KEY,
  collection_id uuid NOT NULL REFERENCES pim.collection(id),
  code varchar(20) NOT NULL UNIQUE,
  name varchar(120) NOT NULL,
  release_at timestamptz,
  member_early_access_at timestamptz,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','released')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (member_early_access_at IS NULL OR (release_at IS NOT NULL AND member_early_access_at <= release_at))
);

CREATE TABLE IF NOT EXISTS pim.category (
  id uuid PRIMARY KEY,
  parent_id uuid REFERENCES pim.category(id),
  code varchar(20) NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9_]+$'),
  name varchar(80) NOT NULL,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 3),
  path ltree NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS category_path_idx ON pim.category USING gist (path);

-- ---------- size and colour ----------
CREATE TABLE IF NOT EXISTS pim.size_scale (
  id uuid PRIMARY KEY,
  code varchar(20) NOT NULL UNIQUE,
  name varchar(80) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS pim.size (
  id uuid PRIMARY KEY,
  size_scale_id uuid NOT NULL REFERENCES pim.size_scale(id),
  code varchar(10) NOT NULL CHECK (code ~ '^[A-Z0-9]+$'),
  label varchar(20) NOT NULL,
  sort_order smallint NOT NULL,
  UNIQUE (size_scale_id, code),
  UNIQUE (size_scale_id, sort_order)
);

CREATE TABLE IF NOT EXISTS pim.colour (
  id uuid PRIMARY KEY,
  code varchar(10) NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]+$'),
  name varchar(60) NOT NULL,
  colour_family varchar(30),
  hex char(7) CHECK (hex IS NULL OR hex ~ '^#[0-9A-Fa-f]{6}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

-- ---------- style, style colour, SKU, barcode ----------
CREATE TABLE IF NOT EXISTS pim.style (
  id uuid PRIMARY KEY,
  style_code varchar(20) NOT NULL UNIQUE CHECK (style_code ~ '^[A-Z0-9][A-Z0-9-]*$'),
  name varchar(120) NOT NULL,
  category_id uuid NOT NULL REFERENCES pim.category(id),
  gender text NOT NULL CHECK (gender IN ('men','women','unisex','na')),
  season_id uuid NOT NULL REFERENCES pim.season(id),
  collection_id uuid REFERENCES pim.collection(id),
  size_scale_id uuid NOT NULL REFERENCES pim.size_scale(id),
  hsn_code_id uuid REFERENCES tax.hsn_code(id),
  description text,
  care_instructions text,
  is_apparel boolean NOT NULL DEFAULT true,
  -- set when another module references the style (first PO line): code and size scale become immutable (§4.2 rules)
  referenced_at timestamptz,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_development','approved','active','discontinued')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (status NOT IN ('active') OR hsn_code_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS style_name_trgm ON pim.style USING gin (name gin_trgm_ops);

CREATE TABLE IF NOT EXISTS pim.style_colour (
  id uuid PRIMARY KEY,
  style_id uuid NOT NULL REFERENCES pim.style(id),
  colour_id uuid NOT NULL REFERENCES pim.colour(id),
  code varchar(30) NOT NULL UNIQUE,
  drop_release_id uuid REFERENCES pim.drop_release(id),
  bulk_approved boolean NOT NULL DEFAULT false,
  bulk_approved_at timestamptz,
  bulk_approval_sample_id uuid,  -- FK to dev.sample added by the DEV migration
  first_po_approved_at timestamptz,  -- after this, bulk approval can no longer be revoked
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','discontinued')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (style_id, colour_id),
  CHECK (NOT bulk_approved OR bulk_approved_at IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS pim.sku (
  id uuid PRIMARY KEY,
  style_colour_id uuid NOT NULL REFERENCES pim.style_colour(id),
  size_id uuid NOT NULL REFERENCES pim.size(id),
  sku_code varchar(40) NOT NULL UNIQUE,
  unit_weight_kg numeric(12,3) CHECK (unit_weight_kg IS NULL OR unit_weight_kg > 0),
  has_activity boolean NOT NULL DEFAULT false,  -- stock or PO lines exist; set by INV / SRC
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked','discontinued')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  UNIQUE (style_colour_id, size_id)
);

CREATE SEQUENCE IF NOT EXISTS pim.barcode_seq START 1;

CREATE TABLE IF NOT EXISTS pim.barcode (
  id uuid PRIMARY KEY,
  sku_id uuid NOT NULL REFERENCES pim.sku(id),
  value varchar(50) NOT NULL UNIQUE,
  symbology text NOT NULL CHECK (symbology IN ('EAN13','CODE128')),
  is_primary boolean NOT NULL DEFAULT false,
  source text NOT NULL DEFAULT 'enzi_generated' CHECK (source IN ('enzi_generated','supplier')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (symbology <> 'EAN13' OR value ~ '^[0-9]{13}$')
);
CREATE UNIQUE INDEX IF NOT EXISTS barcode_one_primary ON pim.barcode (sku_id) WHERE is_primary;

-- ---------- materials and technologies ----------
CREATE TABLE IF NOT EXISTS pim.material (
  id uuid PRIMARY KEY,
  material_code varchar(30) NOT NULL UNIQUE CHECK (material_code ~ '^[A-Z0-9][A-Z0-9-]*$'),
  name varchar(120) NOT NULL,
  material_type text NOT NULL CHECK (material_type IN ('fabric','trim','label','packaging','other')),
  composition varchar(200),
  construction varchar(80),
  width_cm numeric(7,2) CHECK (width_cm IS NULL OR width_cm > 0),
  gsm numeric(7,2) CHECK (gsm IS NULL OR gsm > 0),
  colour_id uuid REFERENCES pim.colour(id),
  base_uom varchar(10) NOT NULL REFERENCES org.uom(code),
  default_supplier_id uuid,  -- FK to src.supplier added by the SRC migration
  attributes jsonb NOT NULL DEFAULT '{}',  -- further attributes pending OD-10
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
ALTER TABLE org.uom_conversion DROP CONSTRAINT IF EXISTS uom_conversion_material_fk;
ALTER TABLE org.uom_conversion ADD CONSTRAINT uom_conversion_material_fk FOREIGN KEY (material_id) REFERENCES pim.material(id);

CREATE TABLE IF NOT EXISTS pim.technology (
  id uuid PRIMARY KEY,
  code varchar(30) NOT NULL UNIQUE,
  name varchar(80) NOT NULL,
  description text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS pim.material_technology (
  material_id uuid NOT NULL REFERENCES pim.material(id),
  technology_id uuid NOT NULL REFERENCES pim.technology(id),
  PRIMARY KEY (material_id, technology_id)
);

CREATE TABLE IF NOT EXISTS pim.style_technology (
  style_id uuid NOT NULL REFERENCES pim.style(id),
  technology_id uuid NOT NULL REFERENCES pim.technology(id),
  PRIMARY KEY (style_id, technology_id)
);

-- ---------- pricing ----------
CREATE TABLE IF NOT EXISTS pim.price_list (
  id uuid PRIMARY KEY,
  code varchar(20) NOT NULL UNIQUE,
  name varchar(80) NOT NULL,
  list_type text NOT NULL CHECK (list_type IN ('retail','member')),
  currency char(3) NOT NULL REFERENCES org.currency(code),
  prices_include_tax boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

-- A price change is a document: proposed by a merchandiser, approved under PRICE_CHANGE, then applied.
CREATE TABLE IF NOT EXISTS pim.price_change (
  id uuid PRIMARY KEY,
  doc_no varchar(30) NOT NULL UNIQUE,
  price_list_id uuid NOT NULL REFERENCES pim.price_list(id),
  reason varchar(300),
  valid_from timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','rejected','cancelled')),
  approval_request_id uuid REFERENCES wf.approval_request(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);
CREATE SEQUENCE IF NOT EXISTS pim.price_change_seq START 1;

CREATE TABLE IF NOT EXISTS pim.price_change_line (
  id uuid PRIMARY KEY,
  price_change_id uuid NOT NULL REFERENCES pim.price_change(id),
  line_no integer NOT NULL,
  style_colour_id uuid REFERENCES pim.style_colour(id),
  sku_id uuid REFERENCES pim.sku(id),
  price numeric(18,4) NOT NULL CHECK (price > 0),
  mrp numeric(18,4),
  UNIQUE (price_change_id, line_no),
  CHECK ((style_colour_id IS NULL) <> (sku_id IS NULL)),
  CHECK (mrp IS NULL OR mrp >= price)
);

CREATE TABLE IF NOT EXISTS pim.price_list_item (
  id uuid PRIMARY KEY,
  price_list_id uuid NOT NULL REFERENCES pim.price_list(id),
  style_colour_id uuid REFERENCES pim.style_colour(id),
  sku_id uuid REFERENCES pim.sku(id),
  price numeric(18,4) NOT NULL CHECK (price > 0),
  mrp numeric(18,4),
  valid_from timestamptz NOT NULL,
  valid_to timestamptz,
  price_change_id uuid NOT NULL REFERENCES pim.price_change(id),
  approval_request_id uuid NOT NULL REFERENCES wf.approval_request(id),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK ((style_colour_id IS NULL) <> (sku_id IS NULL)),
  CHECK (mrp IS NULL OR mrp >= price),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  EXCLUDE USING gist (
    price_list_id WITH =,
    coalesce(style_colour_id, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    coalesce(sku_id, '00000000-0000-0000-0000-000000000000'::uuid) WITH =,
    tstzrange(valid_from, valid_to, '[)') WITH &&)
);
CREATE INDEX IF NOT EXISTS price_list_item_lookup ON pim.price_list_item (price_list_id, style_colour_id, sku_id, valid_from);

CREATE TABLE IF NOT EXISTS pim.similar_style (
  style_id uuid NOT NULL REFERENCES pim.style(id),
  similar_style_id uuid NOT NULL REFERENCES pim.style(id),
  rank smallint NOT NULL DEFAULT 1,
  PRIMARY KEY (style_id, similar_style_id),
  CHECK (style_id <> similar_style_id)
);

-- ---------- seed data ----------
INSERT INTO pim.category (id, parent_id, code, name, level, path) VALUES
  (public.enzi_seed_uuid('cat:MEN'), NULL, 'MEN', 'Men''s', 1, 'MEN'),
  (public.enzi_seed_uuid('cat:WOMEN'), NULL, 'WOMEN', 'Women''s', 1, 'WOMEN'),
  (public.enzi_seed_uuid('cat:OTHERS'), NULL, 'OTHERS', 'Others', 1, 'OTHERS')
ON CONFLICT (code) DO NOTHING;

INSERT INTO pim.size_scale (id, code, name) VALUES
  (public.enzi_seed_uuid('scale:ALPHA_XS_XXL'), 'ALPHA_XS_XXL', 'XS to XXL'),
  (public.enzi_seed_uuid('scale:ONE_SIZE'), 'ONE_SIZE', 'One size (non-apparel, OD-17)')
ON CONFLICT (code) DO NOTHING;
INSERT INTO pim.size (id, size_scale_id, code, label, sort_order)
SELECT public.enzi_seed_uuid('size:ALPHA:' || s.code), public.enzi_seed_uuid('scale:ALPHA_XS_XXL'), s.code, s.code, s.ord
FROM (VALUES ('XS',1),('S',2),('M',3),('L',4),('XL',5),('XXL',6)) AS s(code, ord)
ON CONFLICT (size_scale_id, code) DO NOTHING;
INSERT INTO pim.size (id, size_scale_id, code, label, sort_order)
VALUES (public.enzi_seed_uuid('size:ONE:OS'), public.enzi_seed_uuid('scale:ONE_SIZE'), 'OS', 'One size', 1)
ON CONFLICT (size_scale_id, code) DO NOTHING;

-- The nine Comfort Tech properties (BR p.14)
INSERT INTO pim.technology (id, code, name) VALUES
  (public.enzi_seed_uuid('tech:FOUR_WAY_STRETCH'), 'FOUR_WAY_STRETCH', 'Four-way stretch'),
  (public.enzi_seed_uuid('tech:SOFT_BRUSHED'), 'SOFT_BRUSHED', 'Soft brushed'),
  (public.enzi_seed_uuid('tech:SUSTAINABLE_ORGANIC'), 'SUSTAINABLE_ORGANIC', 'Sustainable organic'),
  (public.enzi_seed_uuid('tech:THERMOREGULATING'), 'THERMOREGULATING', 'Thermoregulating'),
  (public.enzi_seed_uuid('tech:MOISTURE_WICKING'), 'MOISTURE_WICKING', 'Moisture wicking'),
  (public.enzi_seed_uuid('tech:QUICK_DRY'), 'QUICK_DRY', 'Quick dry'),
  (public.enzi_seed_uuid('tech:ODOUR_RESISTANT'), 'ODOUR_RESISTANT', 'Odour resistant'),
  (public.enzi_seed_uuid('tech:UV_PROTECTION'), 'UV_PROTECTION', 'UV protection'),
  (public.enzi_seed_uuid('tech:ANTI_CREASE'), 'ANTI_CREASE', 'Anti-crease')
ON CONFLICT (code) DO NOTHING;

INSERT INTO pim.price_list (id, code, name, list_type, currency, prices_include_tax) VALUES
  (public.enzi_seed_uuid('pl:RETAIL_INR'), 'RETAIL_INR', 'Retail price list (INR)', 'retail', 'INR', true),
  (public.enzi_seed_uuid('pl:MEMBER_INR'), 'MEMBER_INR', 'Member price list (INR)', 'member', 'INR', true)
ON CONFLICT (code) DO NOTHING;

-- ---------- permissions and grants (§11.3 "Styles, SKUs, materials", "Retail / member prices", "Tax config") ----------
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:pim.style.view'), 'pim.style.view', 'View styles, SKUs, materials and range', false),
  (public.enzi_seed_uuid('perm:pim.style.manage'), 'pim.style.manage', 'Create and modify styles, colours and SKUs', false),
  (public.enzi_seed_uuid('perm:pim.range.manage'), 'pim.range.manage', 'Maintain seasons, collections, drops, categories, scales and colours', false),
  (public.enzi_seed_uuid('perm:pim.material.manage'), 'pim.material.manage', 'Maintain materials and technologies', false),
  (public.enzi_seed_uuid('perm:pim.price.view'), 'pim.price.view', 'View retail and member prices', false),
  (public.enzi_seed_uuid('perm:pim.price.propose'), 'pim.price.propose', 'Propose price changes (approved under PRICE_CHANGE)', false),
  (public.enzi_seed_uuid('perm:pim.report.export'), 'pim.report.export', 'Export price lists and SKU matrices', false),
  (public.enzi_seed_uuid('perm:tax.config.view'), 'tax.config.view', 'View HSN codes and tax rate rules', false),
  (public.enzi_seed_uuid('perm:tax.config.propose'), 'tax.config.propose', 'Propose tax configuration changes (TAX_CONFIG_CHANGE)', true)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant(code, ARRAY['pim.style.view'])
FROM iam.role WHERE code NOT IN ('HR_MANAGER','EMPLOYEE','LINE_MANAGER','EXTERNAL_REVIEWER','PRIVACY_OFFICER');
SELECT public.enzi_grant(code, ARRAY['pim.price.view'])
FROM iam.role WHERE code IN ('FOUNDER','LEADERSHIP_VIEWER','DESIGNER','MERCHANDISER','SOURCING_MANAGER','SOURCING_LEAD','HO_INVENTORY_CONTROLLER',
  'STORE_MANAGER','STORE_STAFF','ECOM_OPS','CS_AGENT','CRM_MANAGER','AP_ACCOUNTANT','FINANCE_CONTROLLER');
SELECT public.enzi_grant('DESIGNER', ARRAY['pim.style.manage','pim.material.manage']);
SELECT public.enzi_grant('MERCHANDISER', ARRAY['pim.style.manage','pim.range.manage','pim.material.manage','pim.price.propose','pim.report.export']);
SELECT public.enzi_grant('FOUNDER', ARRAY['pim.report.export','tax.config.view']);
SELECT public.enzi_grant('FINANCE_CONTROLLER', ARRAY['tax.config.view','tax.config.propose','pim.report.export']);
SELECT public.enzi_grant('EXTERNAL_REVIEWER', ARRAY['tax.config.view']);
SELECT public.enzi_grant('AP_ACCOUNTANT', ARRAY['tax.config.view']);
