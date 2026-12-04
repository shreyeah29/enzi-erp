-- 0005 CTL exception register core (spec §4.18, §5.21, §6.15). Dashboards and report packs come in M4.

CREATE TABLE IF NOT EXISTS ctl.exception_rule (
  id uuid PRIMARY KEY,
  exception_type varchar(40) NOT NULL UNIQUE CHECK (exception_type ~ '^[a-z_]+$'),
  description varchar(200) NOT NULL,
  default_owner_role_id uuid NOT NULL REFERENCES iam.role(id),
  escalation_role_id uuid REFERENCES iam.role(id),
  deadline_hours integer NOT NULL CHECK (deadline_hours > 0),
  escalate_after_hours integer CHECK (escalate_after_hours IS NULL OR escalate_after_hours > 0),  -- OD-37
  default_severity text NOT NULL DEFAULT 'medium' CHECK (default_severity IN ('low','medium','high','critical')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1
);

CREATE SEQUENCE IF NOT EXISTS ctl.exception_seq START 1;

CREATE TABLE IF NOT EXISTS ctl.exception (
  id uuid PRIMARY KEY,
  exception_no varchar(20) NOT NULL UNIQUE,
  exception_type varchar(40) NOT NULL REFERENCES ctl.exception_rule(exception_type),
  source_type varchar(60) NOT NULL,
  source_id uuid NOT NULL,
  title varchar(300) NOT NULL,
  severity text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  legal_entity_id uuid REFERENCES org.legal_entity(id),
  location_id uuid REFERENCES org.location(id),
  owner_user_id uuid NOT NULL REFERENCES iam."user"(id),
  deadline_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved','closed')),
  data jsonb NOT NULL DEFAULT '{}',
  resolution_reason_code_id uuid REFERENCES org.reason_code(id),
  resolution_note text,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES iam."user"(id),
  escalated_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  row_version integer NOT NULL DEFAULT 1,
  CHECK (status NOT IN ('resolved','closed') OR (resolution_note IS NOT NULL AND resolution_reason_code_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS exception_one_open ON ctl.exception (exception_type, source_type, source_id) WHERE status IN ('open','acknowledged');
CREATE INDEX IF NOT EXISTS exception_owner_idx ON ctl.exception (owner_user_id, status);
CREATE INDEX IF NOT EXISTS exception_deadline_idx ON ctl.exception (deadline_at) WHERE status IN ('open','acknowledged');

CREATE TABLE IF NOT EXISTS ctl.exception_event (
  id uuid PRIMARY KEY,
  exception_id uuid NOT NULL REFERENCES ctl.exception(id),
  event text NOT NULL CHECK (event IN ('created','acknowledged','reassigned','deadline_changed','escalated','commented','resolved','closed','reopened')),
  by_user_id uuid REFERENCES iam."user"(id),
  at timestamptz NOT NULL DEFAULT now(),
  data jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS exception_event_idx ON ctl.exception_event (exception_id, at);

-- Default rules [ASM, OD-37]: owner role, deadline and escalation per type.
INSERT INTO ctl.exception_rule (id, exception_type, description, default_owner_role_id, escalation_role_id, deadline_hours, escalate_after_hours, default_severity)
SELECT public.enzi_seed_uuid('exrule:' || r.t), r.t, r.d, o.id, e.id, r.h, r.eh, r.sev
FROM (VALUES
  ('failed_inspection', 'Inspection failed', 'QC_MANAGER', 'SOURCING_LEAD', 48, 24, 'high'),
  ('negative_review', 'Negative customer review', 'CS_AGENT', 'ECOM_OPS', 24, 24, 'medium'),
  ('stock_difference', 'Stock difference (transfer, count or receipt)', 'HO_INVENTORY_CONTROLLER', 'FINANCE_CONTROLLER', 72, 48, 'medium'),
  ('late_shipment', 'Shipment late against plan', 'LOGISTICS_COORDINATOR', 'SOURCING_LEAD', 48, 24, 'high'),
  ('failed_delivery', 'Courier delivery attempt failed', 'ECOM_OPS', 'ECOM_OPS', 24, 24, 'medium'),
  ('late_po', 'Purchase order late against ex-factory + grace', 'SOURCING_MANAGER', 'SOURCING_LEAD', 48, 24, 'high'),
  ('session_cash_difference', 'POS session cash difference', 'STORE_MANAGER', 'FINANCE_CONTROLLER', 24, 24, 'medium')
) AS r(t, d, owner, esc, h, eh, sev)
JOIN iam.role o ON o.code = r.owner LEFT JOIN iam.role e ON e.code = r.esc
ON CONFLICT (exception_type) DO NOTHING;

INSERT INTO org.reason_code (id, domain, code, description, requires_note) VALUES
  (public.enzi_seed_uuid('rc:exception_resolution:FIXED'), 'exception_resolution', 'FIXED', 'Root cause fixed', true),
  (public.enzi_seed_uuid('rc:exception_resolution:ACCEPTED'), 'exception_resolution', 'ACCEPTED', 'Accepted as is', true),
  (public.enzi_seed_uuid('rc:exception_resolution:SUPPLIER'), 'exception_resolution', 'SUPPLIER', 'Charged back to supplier', true),
  (public.enzi_seed_uuid('rc:exception_resolution:WRITTEN_OFF'), 'exception_resolution', 'WRITTEN_OFF', 'Written off', true),
  (public.enzi_seed_uuid('rc:exception_resolution:DUPLICATE'), 'exception_resolution', 'DUPLICATE', 'Duplicate', true)
ON CONFLICT (domain, code) DO NOTHING;

INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:ctl.exception.view'), 'ctl.exception.view', 'View own exceptions', false),
  (public.enzi_seed_uuid('perm:ctl.exception.view_all'), 'ctl.exception.view_all', 'View all exceptions', false),
  (public.enzi_seed_uuid('perm:ctl.exception.reassign'), 'ctl.exception.reassign', 'Reassign exceptions and change deadlines', false),
  (public.enzi_seed_uuid('perm:ctl.exception.close'), 'ctl.exception.close', 'Close resolved exceptions', false),
  (public.enzi_seed_uuid('perm:ctl.rule.manage'), 'ctl.rule.manage', 'Maintain exception rules', false)
ON CONFLICT (code) DO NOTHING;

SELECT public.enzi_grant(code, ARRAY['ctl.exception.view']) FROM iam.role;
SELECT public.enzi_grant(code, ARRAY['ctl.exception.view_all','ctl.exception.reassign','ctl.exception.close'])
FROM iam.role WHERE code IN ('FOUNDER','SOURCING_LEAD','QC_MANAGER','HO_INVENTORY_CONTROLLER','STORE_MANAGER','ECOM_OPS','FINANCE_CONTROLLER','IT_ADMIN','LEADERSHIP_VIEWER');
SELECT public.enzi_grant('IT_ADMIN', ARRAY['ctl.rule.manage']);

INSERT INTO msg.template (id, code, channel, subject, body, variables, category, status) VALUES
  (public.enzi_seed_uuid('tpl:CTL_EXCEPTION_ASSIGNED:email'), 'CTL_EXCEPTION_ASSIGNED', 'email', 'Exception {{no}} assigned to you',
   'Exception {{no}} ({{type}}): {{title}}. Deadline {{deadline}}.', '["no","type","title","deadline"]', 'transactional', 'approved'),
  (public.enzi_seed_uuid('tpl:CTL_EXCEPTION_OVERDUE:email'), 'CTL_EXCEPTION_OVERDUE', 'email', 'Exception {{no}} is past its deadline',
   'Exception {{no}} ({{type}}) owned by {{owner}} passed its deadline {{deadline}}: {{title}}.', '["no","type","owner","deadline","title"]', 'transactional', 'approved')
ON CONFLICT (code, channel, locale) DO NOTHING;
