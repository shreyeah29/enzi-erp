-- 0003 Platform seed: system roles (§11.2), platform permissions (§11.1), approval policies (§5.4.4).
-- Seed ids come from public.enzi_seed_uuid(key) so re-runs and later migrations can refer to them deterministically.

INSERT INTO iam.role (id, code, name, is_system, default_scope) VALUES
  (public.enzi_seed_uuid('role:FOUNDER'), 'FOUNDER', 'Founder & CEO', true, 'global'),
  (public.enzi_seed_uuid('role:LEADERSHIP_VIEWER'), 'LEADERSHIP_VIEWER', 'Leadership viewer', true, 'global'),
  (public.enzi_seed_uuid('role:DESIGNER'), 'DESIGNER', 'Designer', true, 'global'),
  (public.enzi_seed_uuid('role:MERCHANDISER'), 'MERCHANDISER', 'Merchandiser', true, 'global'),
  (public.enzi_seed_uuid('role:SOURCING_MANAGER'), 'SOURCING_MANAGER', 'Sourcing manager', true, 'legal_entity'),
  (public.enzi_seed_uuid('role:SOURCING_LEAD'), 'SOURCING_LEAD', 'Sourcing lead', true, 'global'),
  (public.enzi_seed_uuid('role:PRODUCTION_COORDINATOR'), 'PRODUCTION_COORDINATOR', 'Production coordinator', true, 'global'),
  (public.enzi_seed_uuid('role:QC_INSPECTOR'), 'QC_INSPECTOR', 'QC inspector', true, 'global'),
  (public.enzi_seed_uuid('role:AGENCY_INSPECTOR'), 'AGENCY_INSPECTOR', 'Agency inspector', true, 'global'),
  (public.enzi_seed_uuid('role:QC_MANAGER'), 'QC_MANAGER', 'QC manager', true, 'global'),
  (public.enzi_seed_uuid('role:LOGISTICS_COORDINATOR'), 'LOGISTICS_COORDINATOR', 'Logistics coordinator', true, 'global'),
  (public.enzi_seed_uuid('role:WAREHOUSE_SUPERVISOR'), 'WAREHOUSE_SUPERVISOR', 'Warehouse supervisor', true, 'location'),
  (public.enzi_seed_uuid('role:WAREHOUSE_OPERATOR'), 'WAREHOUSE_OPERATOR', 'Warehouse operator', true, 'location'),
  (public.enzi_seed_uuid('role:HO_INVENTORY_CONTROLLER'), 'HO_INVENTORY_CONTROLLER', 'HO inventory controller', true, 'global'),
  (public.enzi_seed_uuid('role:STORE_MANAGER'), 'STORE_MANAGER', 'Store manager', true, 'location'),
  (public.enzi_seed_uuid('role:STORE_STAFF'), 'STORE_STAFF', 'Store staff', true, 'location'),
  (public.enzi_seed_uuid('role:ECOM_OPS'), 'ECOM_OPS', 'E-commerce operations', true, 'global'),
  (public.enzi_seed_uuid('role:CS_AGENT'), 'CS_AGENT', 'Customer service agent', true, 'global'),
  (public.enzi_seed_uuid('role:CRM_MANAGER'), 'CRM_MANAGER', 'CRM manager', true, 'global'),
  (public.enzi_seed_uuid('role:AP_ACCOUNTANT'), 'AP_ACCOUNTANT', 'AP accountant', true, 'legal_entity'),
  (public.enzi_seed_uuid('role:FINANCE_CONTROLLER'), 'FINANCE_CONTROLLER', 'Finance controller', true, 'global'),
  (public.enzi_seed_uuid('role:EXTERNAL_REVIEWER'), 'EXTERNAL_REVIEWER', 'External reviewer', true, 'global'),
  (public.enzi_seed_uuid('role:HR_MANAGER'), 'HR_MANAGER', 'HR manager', true, 'global'),
  (public.enzi_seed_uuid('role:EMPLOYEE'), 'EMPLOYEE', 'Employee', true, 'self'),
  (public.enzi_seed_uuid('role:LINE_MANAGER'), 'LINE_MANAGER', 'Line manager', true, 'self'),
  (public.enzi_seed_uuid('role:IT_ADMIN'), 'IT_ADMIN', 'IT administrator', true, 'global'),
  (public.enzi_seed_uuid('role:PRIVACY_OFFICER'), 'PRIVACY_OFFICER', 'Privacy officer', true, 'global')
ON CONFLICT (code) DO NOTHING;

-- Permission catalogue for the platform. Business modules add theirs in their own migrations.
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (public.enzi_seed_uuid('perm:org.legal_entity.view'), 'org.legal_entity.view', 'View legal entities', false),
  (public.enzi_seed_uuid('perm:org.legal_entity.manage'), 'org.legal_entity.manage', 'Create and modify legal entities and tax registrations', true),
  (public.enzi_seed_uuid('perm:org.location.view'), 'org.location.view', 'View locations', false),
  (public.enzi_seed_uuid('perm:org.location.manage'), 'org.location.manage', 'Create and modify locations', false),
  (public.enzi_seed_uuid('perm:org.fx.view'), 'org.fx.view', 'View FX rates', false),
  (public.enzi_seed_uuid('perm:org.fx.manage'), 'org.fx.manage', 'Record FX rates', false),
  (public.enzi_seed_uuid('perm:org.master.manage'), 'org.master.manage', 'Maintain UOM conversions and reason codes', false),
  (public.enzi_seed_uuid('perm:org.number_series.manage'), 'org.number_series.manage', 'Maintain number series', true),
  (public.enzi_seed_uuid('perm:fin.period.manage'), 'fin.period.manage', 'Create, close and reopen fiscal periods', true),
  (public.enzi_seed_uuid('perm:iam.user.view'), 'iam.user.view', 'View users and role assignments', false),
  (public.enzi_seed_uuid('perm:iam.user.manage'), 'iam.user.manage', 'Create users, assign roles, lock and unlock', true),
  (public.enzi_seed_uuid('perm:iam.role.manage'), 'iam.role.manage', 'Create and modify roles', true),
  (public.enzi_seed_uuid('perm:iam.device.manage'), 'iam.device.manage', 'Enrol and revoke devices', true),
  (public.enzi_seed_uuid('perm:iam.api_client.manage'), 'iam.api_client.manage', 'Create and revoke API clients', true),
  (public.enzi_seed_uuid('perm:wf.approval.view'), 'wf.approval.view', 'View approval requests', false),
  (public.enzi_seed_uuid('perm:wf.approval.decide'), 'wf.approval.decide', 'Decide approval requests addressed to me', false),
  (public.enzi_seed_uuid('perm:wf.policy.manage'), 'wf.policy.manage', 'Maintain approval policies', true),
  (public.enzi_seed_uuid('perm:doc.file.upload'), 'doc.file.upload', 'Upload files and attach them', false),
  (public.enzi_seed_uuid('perm:doc.file.legal_hold'), 'doc.file.legal_hold', 'Place or release legal hold', true),
  (public.enzi_seed_uuid('perm:msg.template.manage'), 'msg.template.manage', 'Maintain message templates', false),
  (public.enzi_seed_uuid('perm:msg.message.view'), 'msg.message.view', 'View message delivery log', false),
  (public.enzi_seed_uuid('perm:intg.admin'), 'intg.admin', 'Integration console: endpoints, dead letters, replay', true),
  (public.enzi_seed_uuid('perm:audit.log.view'), 'audit.log.view', 'Search the audit log', true),
  (public.enzi_seed_uuid('perm:audit.log.export'), 'audit.log.export', 'Export the audit log', true)
ON CONFLICT (code) DO NOTHING;

-- Grants (§11.3, "Users, roles, devices, integrations" and "Audit log" rows; masters readable by all staff roles).
CREATE OR REPLACE FUNCTION public.enzi_grant(p_role text, p_perms text[]) RETURNS void LANGUAGE sql AS $$
  INSERT INTO iam.role_permission (role_id, permission_id)
  SELECT r.id, p.id FROM iam.role r JOIN iam.permission p ON p.code = ANY (p_perms) WHERE r.code = p_role
  ON CONFLICT DO NOTHING;
$$;

SELECT public.enzi_grant(code, ARRAY['org.legal_entity.view','org.location.view','org.fx.view','wf.approval.view',
                                     'wf.approval.decide','doc.file.upload'])
FROM iam.role WHERE code NOT IN ('EMPLOYEE','LINE_MANAGER');
SELECT public.enzi_grant('EMPLOYEE', ARRAY['doc.file.upload','wf.approval.view']);
SELECT public.enzi_grant('LINE_MANAGER', ARRAY['wf.approval.view','wf.approval.decide']);
SELECT public.enzi_grant('IT_ADMIN', ARRAY['org.legal_entity.manage','org.location.manage','org.master.manage','iam.user.view',
  'iam.user.manage','iam.role.manage','iam.device.manage','iam.api_client.manage','wf.policy.manage','msg.template.manage',
  'msg.message.view','intg.admin','audit.log.view']);
SELECT public.enzi_grant('FOUNDER', ARRAY['iam.user.view','audit.log.view','audit.log.export','org.fx.manage',
  'msg.message.view','doc.file.legal_hold']);
SELECT public.enzi_grant('FINANCE_CONTROLLER', ARRAY['org.number_series.manage','fin.period.manage','org.fx.manage',
  'org.legal_entity.manage','audit.log.view']);
SELECT public.enzi_grant('AP_ACCOUNTANT', ARRAY['org.fx.manage']);
SELECT public.enzi_grant('HR_MANAGER', ARRAY['audit.log.view']);
SELECT public.enzi_grant('PRIVACY_OFFICER', ARRAY['audit.log.view','doc.file.legal_hold']);
SELECT public.enzi_grant('ECOM_OPS', ARRAY['msg.message.view']);
SELECT public.enzi_grant('CS_AGENT', ARRAY['msg.message.view']);

-- Approval policies (§5.4.4). Steps name roles; maker-checker is enforced by the engine for every step.
INSERT INTO wf.approval_policy (id, code, doc_type, description, condition_json, priority, active) VALUES
  (public.enzi_seed_uuid('pol:PO_APPROVAL'), 'PO_APPROVAL', 'PO', 'Purchase orders', '{}', 100, true),
  (public.enzi_seed_uuid('pol:PO_PRICE_CHANGE'), 'PO_PRICE_CHANGE', 'PO', 'PO price changes (Founder only, DQ 2.8)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:PRICE_CHANGE'), 'PRICE_CHANGE', 'PRICE_LIST', 'Retail and member price changes', '{}', 100, true),
  (public.enzi_seed_uuid('pol:STOCK_ADJUSTMENT'), 'STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT', 'Stock adjustments (HO only, DQ 6.8)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:COUNT_VARIANCE_POST'), 'COUNT_VARIANCE_POST', 'STOCK_COUNT', 'Posting count variances', '{}', 100, true),
  (public.enzi_seed_uuid('pol:PAYMENT_RUN'), 'PAYMENT_RUN', 'PAYMENT_RUN', 'Supplier payment runs', '{}', 100, true),
  (public.enzi_seed_uuid('pol:SUPPLIER_BANK_CHANGE'), 'SUPPLIER_BANK_CHANGE', 'SUPPLIER', 'Supplier bank detail changes', '{}', 100, true),
  (public.enzi_seed_uuid('pol:TAX_CONFIG_CHANGE'), 'TAX_CONFIG_CHANGE', 'TAX_CONFIG', 'Tax and accounting settings (DQ 1.7)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:ALLOWANCE_TOPUP'), 'ALLOWANCE_TOPUP', 'TRIP', 'Field-allowance top-ups (Founder only, DQ 10.9)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:EXPENSE_CLAIM'), 'EXPENSE_CLAIM', 'EXPENSE_CLAIM', 'Expense claims (manager, DQ 10.7)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:POINTS_ADJUSTMENT'), 'POINTS_ADJUSTMENT', 'POINTS', 'Manual loyalty-point adjustments', '{}', 100, true),
  (public.enzi_seed_uuid('pol:WRITE_OFF'), 'WRITE_OFF', 'WRITE_OFF', 'Write-offs', '{}', 100, true),
  (public.enzi_seed_uuid('pol:MANUAL_JOURNAL'), 'MANUAL_JOURNAL', 'JOURNAL', 'Manual journals (§11.4)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:SENSITIVE_ROLE_GRANT'), 'SENSITIVE_ROLE_GRANT', 'ROLE', 'Adding sensitive permissions to a custom role (§11.1)', '{}', 100, true),
  (public.enzi_seed_uuid('pol:SPECIAL_USE_FAILED_GOODS'), 'SPECIAL_USE_FAILED_GOODS', 'QA_DISPOSITION', 'Use of failed goods (disabled until OD-34)', '{}', 100, false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO wf.approval_policy_step (id, policy_id, step_no, approver_role_id, timeout_hours)
SELECT public.enzi_seed_uuid('step:' || p.code || ':' || s.step_no), p.id, s.step_no, r.id, s.timeout_hours
FROM (VALUES
  ('PO_APPROVAL', 1, 'FOUNDER', 48),
  ('PO_PRICE_CHANGE', 1, 'FOUNDER', 48),
  ('PRICE_CHANGE', 1, 'FOUNDER', 48),
  ('STOCK_ADJUSTMENT', 1, 'HO_INVENTORY_CONTROLLER', 24),
  ('COUNT_VARIANCE_POST', 1, 'HO_INVENTORY_CONTROLLER', 24),
  ('PAYMENT_RUN', 1, 'FINANCE_CONTROLLER', 24),
  ('SUPPLIER_BANK_CHANGE', 1, 'FINANCE_CONTROLLER', 24),
  ('TAX_CONFIG_CHANGE', 1, 'EXTERNAL_REVIEWER', 72),
  ('ALLOWANCE_TOPUP', 1, 'FOUNDER', 24),
  ('EXPENSE_CLAIM', 1, 'LINE_MANAGER', 72),
  ('POINTS_ADJUSTMENT', 1, 'CRM_MANAGER', 48),
  ('WRITE_OFF', 1, 'FINANCE_CONTROLLER', 48),
  ('MANUAL_JOURNAL', 1, 'FINANCE_CONTROLLER', 48),
  ('SENSITIVE_ROLE_GRANT', 1, 'FOUNDER', 72),
  ('SPECIAL_USE_FAILED_GOODS', 1, 'FOUNDER', 48)
) AS s(policy, step_no, role, timeout_hours)
JOIN wf.approval_policy p ON p.code = s.policy
JOIN iam.role r ON r.code = s.role
ON CONFLICT (policy_id, step_no) DO NOTHING;

INSERT INTO org.reason_code (id, domain, code, description, requires_note) VALUES
  (public.enzi_seed_uuid('rc:adjustment:DAMAGED'), 'adjustment', 'DAMAGED', 'Damaged goods', true),
  (public.enzi_seed_uuid('rc:adjustment:LOST'), 'adjustment', 'LOST', 'Lost or stolen', true),
  (public.enzi_seed_uuid('rc:adjustment:FOUND'), 'adjustment', 'FOUND', 'Found stock', false),
  (public.enzi_seed_uuid('rc:adjustment:SAMPLE'), 'adjustment', 'SAMPLE', 'Used as sample', true),
  (public.enzi_seed_uuid('rc:count_variance:COUNT'), 'count_variance', 'COUNT', 'Count variance', false),
  (public.enzi_seed_uuid('rc:delay:MATERIAL'), 'delay', 'MATERIAL', 'Material late', false),
  (public.enzi_seed_uuid('rc:delay:CAPACITY'), 'delay', 'CAPACITY', 'Factory capacity', false),
  (public.enzi_seed_uuid('rc:delay:QUALITY'), 'delay', 'QUALITY', 'Quality rework', false),
  (public.enzi_seed_uuid('rc:return:SIZE'), 'return', 'SIZE', 'Size or fit', false),
  (public.enzi_seed_uuid('rc:return:DEFECT'), 'return', 'DEFECT', 'Defective', true),
  (public.enzi_seed_uuid('rc:return:CHANGED_MIND'), 'return', 'CHANGED_MIND', 'Changed mind', false),
  (public.enzi_seed_uuid('rc:cancellation:CUSTOMER'), 'cancellation', 'CUSTOMER', 'Customer request', false),
  (public.enzi_seed_uuid('rc:cancellation:OOS'), 'cancellation', 'OOS', 'Out of stock', false),
  (public.enzi_seed_uuid('rc:cash_difference:COUNT'), 'cash_difference', 'COUNT', 'Counting difference', true),
  (public.enzi_seed_uuid('rc:po_change:QTY'), 'po_change', 'QTY', 'Quantity change', false),
  (public.enzi_seed_uuid('rc:po_change:PRICE'), 'po_change', 'PRICE', 'Price change', true),
  (public.enzi_seed_uuid('rc:discrepancy:SHORT'), 'discrepancy', 'SHORT', 'Short received', true),
  (public.enzi_seed_uuid('rc:discrepancy:DAMAGED'), 'discrepancy', 'DAMAGED', 'Damaged in transit', true)
ON CONFLICT (domain, code) DO NOTHING;
