import type { Db } from '../db/db.js';
import type { Target } from '../iam/access.service.js';

/**
 * Which module permission lets a user see the attachments of a subject (SECURITY_REVIEW H1). Exact subject types
 * win over the schema prefix. A subject type that matches nothing is refused (fail closed).
 */
const EXACT: Record<string, string> = {
  'dev.sample': 'dev.sample.view',
  'src.supplier': 'src.supplier.view',
  'src.supplier_bank_account': 'src.supplier.view',
  'src.supplier_contract': 'src.supplier.view',
  'wms.pick_list': 'wms.pick.view',
  'wms.package': 'wms.pick.view',
  'wms.manifest': 'wms.pick.view',
  'fin.journal_entry': 'fin.gl.view',
  'fin.settlement_batch': 'fin.settlement.view',
  'fin.intercompany_invoice': 'fin.ic.view',
  'hr.expense_claim': 'hr.expense.view',
  'hr.trip': 'hr.trip.view',
  'hr.allowance_topup': 'hr.trip.view',
  'hr.payroll_period': 'hr.compensation.view',
  'hr.payroll_result': 'hr.compensation.view',
  'hr.attendance': 'hr.attendance.view',
  'crm.customer': 'crm.customer.view_pii',
  'rtn.store_credit_account': 'rtn.store_credit.view',
  'inv.adjustment': 'inv.adjustment.view',
  'inv.count_plan': 'inv.count.view',
  'inv.transfer': 'inv.transfer.view',
  'pos.session': 'pos.session.view',
  'pos.register': 'pos.register.view',
};
const PREFIX: Record<string, string> = {
  pim: 'pim.style.view',
  dev: 'dev.techpack.view',
  src: 'src.po.view',
  prd: 'prd.view',
  qa: 'qa.inspection.view',
  lgx: 'lgx.shipment.view',
  wms: 'wms.receipt.view',
  inv: 'inv.stock.view',
  fin: 'fin.ap.view',
  tax: 'fin.tax.view',
  hr: 'hr.employee.view',
  crm: 'crm.customer.view_pii',
  cs: 'cs.case.view',
  om: 'oms.order.view',
  oms: 'oms.order.view',
  pos: 'pos.sale.view',
  rtn: 'rtn.return.view',
  rpl: 'rpl.view',
  ctl: 'ctl.exception.view',
};

/** Inspectors see the inspections assigned to them without the "view all" permission. */
const ALSO: Record<string, string[]> = { 'qa.inspection.view': ['qa.inspection.perform'] };

/** Any of these permissions (in a scope covering the subject) lets the caller see its attachments. */
export function subjectViewPermissions(subjectType: string): string[] {
  const p = EXACT[subjectType] ?? PREFIX[subjectType.split('.')[0] ?? ''];
  return p ? [p, ...(ALSO[p] ?? [])] : [];
}

/** Retention classes whose download is recorded as `view_sensitive` (spec §13.1 RESTRICTED / PII). */
export const SENSITIVE_CLASSES = new Set(['hr_record', 'customer_pii']);

const IDENT = /^[a-z_]+\.[a-z_]+$/;

/**
 * The legal entity / location of a subject, for the scope check. Subject types are "schema.table" names; when the
 * table exists and has legal_entity_id or location_id columns, they are read from the row. Otherwise (a master
 * record, a subject without scope columns, or one that does not exist) the target is empty: any scope covers it.
 */
export class SubjectScopeResolver {
  private readonly cols = new Map<string, { le: boolean; loc: boolean } | null>();

  constructor(private readonly db: Db) {}

  async target(subjectType: string, subjectId: string): Promise<Target> {
    const c = await this.columns(subjectType);
    if (!c || (!c.le && !c.loc)) return {};
    const [schema, table] = subjectType.split('.') as [string, string];
    const select = [
      c.le ? 'legal_entity_id' : 'NULL::uuid AS legal_entity_id',
      c.loc ? 'location_id' : 'NULL::uuid AS location_id',
    ].join(', ');
    const row = await this.db.one<{ legal_entity_id: string | null; location_id: string | null }>(
      `SELECT ${select} FROM "${schema}"."${table}" WHERE id = $1`,
      [subjectId],
    );
    return row ? { legalEntityId: row.legal_entity_id, locationId: row.location_id } : {};
  }

  private async columns(subjectType: string) {
    if (!IDENT.test(subjectType)) return null;
    if (this.cols.has(subjectType)) return this.cols.get(subjectType)!;
    const [schema, table] = subjectType.split('.') as [string, string];
    const rows = await this.db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('id','legal_entity_id','location_id')`,
      [schema, table],
    );
    const names = new Set(rows.map((r) => r.column_name));
    const v = names.has('id') ? { le: names.has('legal_entity_id'), loc: names.has('location_id') } : null;
    this.cols.set(subjectType, v);
    return v;
  }
}
