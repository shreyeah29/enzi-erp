-- 0003 Platform seed: system roles (§11.2), platform permissions (§11.1), approval policies (§5.4.4).
-- Seed ids are md5-derived so re-runs and later migrations can refer to them deterministically.

INSERT INTO iam.role (id, code, name, is_system, default_scope) VALUES
  (md5('role:FOUNDER')::uuid, 'FOUNDER', 'Founder & CEO', true, 'global'),
  (md5('role:LEADERSHIP_VIEWER')::uuid, 'LEADERSHIP_VIEWER', 'Leadership viewer', true, 'global'),
  (md5('role:DESIGNER')::uuid, 'DESIGNER', 'Designer', true, 'global'),
  (md5('role:MERCHANDISER')::uuid, 'MERCHANDISER', 'Merchandiser', true, 'global'),
  (md5('role:SOURCING_MANAGER')::uuid, 'SOURCING_MANAGER', 'Sourcing manager', true, 'legal_entity'),
  (md5('role:SOURCING_LEAD')::uuid, 'SOURCING_LEAD', 'Sourcing lead', true, 'global'),
  (md5('role:PRODUCTION_COORDINATOR')::uuid, 'PRODUCTION_COORDINATOR', 'Production coordinator', true, 'global'),
  (md5('role:QC_INSPECTOR')::uuid, 'QC_INSPECTOR', 'QC inspector', true, 'global'),
  (md5('role:AGENCY_INSPECTOR')::uuid, 'AGENCY_INSPECTOR', 'Agency inspector', true, 'global'),
  (md5('role:QC_MANAGER')::uuid, 'QC_MANAGER', 'QC manager', true, 'global'),
  (md5('role:LOGISTICS_COORDINATOR')::uuid, 'LOGISTICS_COORDINATOR', 'Logistics coordinator', true, 'global'),
  (md5('role:WAREHOUSE_SUPERVISOR')::uuid, 'WAREHOUSE_SUPERVISOR', 'Warehouse supervisor', true, 'location'),
  (md5('role:WAREHOUSE_OPERATOR')::uuid, 'WAREHOUSE_OPERATOR', 'Warehouse operator', true, 'location'),
  (md5('role:HO_INVENTORY_CONTROLLER')::uuid, 'HO_INVENTORY_CONTROLLER', 'HO inventory controller', true, 'global'),
  (md5('role:STORE_MANAGER')::uuid, 'STORE_MANAGER', 'Store manager', true, 'location'),
  (md5('role:STORE_STAFF')::uuid, 'STORE_STAFF', 'Store staff', true, 'location'),
  (md5('role:ECOM_OPS')::uuid, 'ECOM_OPS', 'E-commerce operations', true, 'global'),
  (md5('role:CS_AGENT')::uuid, 'CS_AGENT', 'Customer service agent', true, 'global'),
  (md5('role:CRM_MANAGER')::uuid, 'CRM_MANAGER', 'CRM manager', true, 'global'),
  (md5('role:AP_ACCOUNTANT')::uuid, 'AP_ACCOUNTANT', 'AP accountant', true, 'legal_entity'),
  (md5('role:FINANCE_CONTROLLER')::uuid, 'FINANCE_CONTROLLER', 'Finance controller', true, 'global'),
  (md5('role:EXTERNAL_REVIEWER')::uuid, 'EXTERNAL_REVIEWER', 'External reviewer', true, 'global'),
  (md5('role:HR_MANAGER')::uuid, 'HR_MANAGER', 'HR manager', true, 'global'),
  (md5('role:EMPLOYEE')::uuid, 'EMPLOYEE', 'Employee', true, 'self'),
  (md5('role:LINE_MANAGER')::uuid, 'LINE_MANAGER', 'Line manager', true, 'self'),
  (md5('role:IT_ADMIN')::uuid, 'IT_ADMIN', 'IT administrator', true, 'global'),
  (md5('role:PRIVACY_OFFICER')::uuid, 'PRIVACY_OFFICER', 'Privacy officer', true, 'global')
ON CONFLICT (code) DO NOTHING;

-- Permission catalogue for the platform. Business modules add theirs in their own migrations.
INSERT INTO iam.permission (id, code, description, is_sensitive) VALUES
  (md5('perm:org.legal_entity.view')::uuid, 'org.legal_entity.view', 'View legal entities', false),
  (md5('perm:org.legal_entity.manage')::uuid, 'org.legal_entity.manage', 'Create and modify legal entities and tax registrations', true),
  (md5('perm:org.location.view')::uuid, 'org.location.view', 'View locations', false),
  (md5('perm:org.location.manage')::uuid, 'org.location.manage', 'Create and modify locations', false),
  (md5('perm:org.fx.view')::uuid, 'org.fx.view', 'View FX rates', false),
  (md5('perm:org.fx.manage')::uuid, 'org.fx.manage', 'Record FX rates', false),
  (md5('perm:org.master.manage')::uuid, 'org.master.manage', 'Maintain UOM conversions and reason codes', false),
  (md5('perm:org.number_series.manage')::uuid, 'org.number_series.manage', 'Maintain number series', true),
  (md5('perm:fin.period.manage')::uuid, 'fin.period.manage', 'Create, close and reopen fiscal periods', true),
  (md5('perm:iam.user.view')::uuid, 'iam.user.view', 'View users and role assignments', false),
  (md5('perm:iam.user.manage')::uuid, 'iam.user.manage', 'Create users, assign roles, lock and unlock', true),
  (md5('perm:iam.role.manage')::uuid, 'iam.role.manage', 'Create and modify roles', true),
  (md5('perm:iam.device.manage')::uuid, 'iam.device.manage', 'Enrol and revoke devices', true),
  (md5('perm:iam.api_client.manage')::uuid, 'iam.api_client.manage', 'Create and revoke API clients', true),
  (md5('perm:wf.approval.view')::uuid, 'wf.approval.view', 'View approval requests', false),
  (md5('perm:wf.approval.decide')::uuid, 'wf.approval.decide', 'Decide approval requests addressed to me', false),
  (md5('perm:wf.policy.manage')::uuid, 'wf.policy.manage', 'Maintain approval policies', true),
  (md5('perm:doc.file.upload')::uuid, 'doc.file.upload', 'Upload files and attach them', false),
  (md5('perm:doc.file.legal_hold')::uuid, 'doc.file.legal_hold', 'Place or release legal hold', true),
  (md5('perm:msg.template.manage')::uuid, 'msg.template.manage', 'Maintain message templates', false),
  (md5('perm:msg.message.view')::uuid, 'msg.message.view', 'View message delivery log', false),
  (md5('perm:intg.admin')::uuid, 'intg.admin', 'Integration console: endpoints, dead letters, replay', true),
  (md5('perm:audit.log.view')::uuid, 'audit.log.view', 'Search the audit log', true),
  (md5('perm:audit.log.export')::uuid, 'audit.log.export', 'Export the audit log', true)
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
  (md5('pol:PO_APPROVAL')::uuid, 'PO_APPROVAL', 'PO', 'Purchase orders', '{}', 100, true),
  (md5('pol:PO_PRICE_CHANGE')::uuid, 'PO_PRICE_CHANGE', 'PO', 'PO price changes (Founder only, DQ 2.8)', '{}', 100, true),
  (md5('pol:PRICE_CHANGE')::uuid, 'PRICE_CHANGE', 'PRICE_LIST', 'Retail and member price changes', '{}', 100, true),
  (md5('pol:STOCK_ADJUSTMENT')::uuid, 'STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT', 'Stock adjustments (HO only, DQ 6.8)', '{}', 100, true),
  (md5('pol:COUNT_VARIANCE_POST')::uuid, 'COUNT_VARIANCE_POST', 'STOCK_COUNT', 'Posting count variances', '{}', 100, true),
  (md5('pol:PAYMENT_RUN')::uuid, 'PAYMENT_RUN', 'PAYMENT_RUN', 'Supplier payment runs', '{}', 100, true),
  (md5('pol:SUPPLIER_BANK_CHANGE')::uuid, 'SUPPLIER_BANK_CHANGE', 'SUPPLIER', 'Supplier bank detail changes', '{}', 100, true),
  (md5('pol:TAX_CONFIG_CHANGE')::uuid, 'TAX_CONFIG_CHANGE', 'TAX_CONFIG', 'Tax and accounting settings (DQ 1.7)', '{}', 100, true),
  (md5('pol:ALLOWANCE_TOPUP')::uuid, 'ALLOWANCE_TOPUP', 'TRIP', 'Field-allowance top-ups (Founder only, DQ 10.9)', '{}', 100, true),
  (md5('pol:EXPENSE_CLAIM')::uuid, 'EXPENSE_CLAIM', 'EXPENSE_CLAIM', 'Expense claims (manager, DQ 10.7)', '{}', 100, true),
  (md5('pol:POINTS_ADJUSTMENT')::uuid, 'POINTS_ADJUSTMENT', 'POINTS', 'Manual loyalty-point adjustments', '{}', 100, true),
  (md5('pol:WRITE_OFF')::uuid, 'WRITE_OFF', 'WRITE_OFF', 'Write-offs', '{}', 100, true),
  (md5('pol:MANUAL_JOURNAL')::uuid, 'MANUAL_JOURNAL', 'JOURNAL', 'Manual journals (§11.4)', '{}', 100, true),
  (md5('pol:SENSITIVE_ROLE_GRANT')::uuid, 'SENSITIVE_ROLE_GRANT', 'ROLE', 'Adding sensitive permissions to a custom role (§11.1)', '{}', 100, true),
  (md5('pol:SPECIAL_USE_FAILED_GOODS')::uuid, 'SPECIAL_USE_FAILED_GOODS', 'QA_DISPOSITION', 'Use of failed goods (disabled until OD-34)', '{}', 100, false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO wf.approval_policy_step (id, policy_id, step_no, approver_role_id, timeout_hours)
SELECT md5('step:' || p.code || ':' || s.step_no)::uuid, p.id, s.step_no, r.id, s.timeout_hours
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
  (md5('rc:adjustment:DAMAGED')::uuid, 'adjustment', 'DAMAGED', 'Damaged goods', true),
  (md5('rc:adjustment:LOST')::uuid, 'adjustment', 'LOST', 'Lost or stolen', true),
  (md5('rc:adjustment:FOUND')::uuid, 'adjustment', 'FOUND', 'Found stock', false),
  (md5('rc:adjustment:SAMPLE')::uuid, 'adjustment', 'SAMPLE', 'Used as sample', true),
  (md5('rc:count_variance:COUNT')::uuid, 'count_variance', 'COUNT', 'Count variance', false),
  (md5('rc:delay:MATERIAL')::uuid, 'delay', 'MATERIAL', 'Material late', false),
  (md5('rc:delay:CAPACITY')::uuid, 'delay', 'CAPACITY', 'Factory capacity', false),
  (md5('rc:delay:QUALITY')::uuid, 'delay', 'QUALITY', 'Quality rework', false),
  (md5('rc:return:SIZE')::uuid, 'return', 'SIZE', 'Size or fit', false),
  (md5('rc:return:DEFECT')::uuid, 'return', 'DEFECT', 'Defective', true),
  (md5('rc:return:CHANGED_MIND')::uuid, 'return', 'CHANGED_MIND', 'Changed mind', false),
  (md5('rc:cancellation:CUSTOMER')::uuid, 'cancellation', 'CUSTOMER', 'Customer request', false),
  (md5('rc:cancellation:OOS')::uuid, 'cancellation', 'OOS', 'Out of stock', false),
  (md5('rc:cash_difference:COUNT')::uuid, 'cash_difference', 'COUNT', 'Counting difference', true),
  (md5('rc:po_change:QTY')::uuid, 'po_change', 'QTY', 'Quantity change', false),
  (md5('rc:po_change:PRICE')::uuid, 'po_change', 'PRICE', 'Price change', true),
  (md5('rc:discrepancy:SHORT')::uuid, 'discrepancy', 'SHORT', 'Short received', true),
  (md5('rc:discrepancy:DAMAGED')::uuid, 'discrepancy', 'DAMAGED', 'Damaged in transit', true)
ON CONFLICT (domain, code) DO NOTHING;
