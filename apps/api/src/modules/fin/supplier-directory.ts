import { Inject, Injectable } from '@nestjs/common';
import { Db } from '../../platform/db/db.js';
import { toApi } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';

export interface SupplierInfo {
  id: string;
  supplier_code: string;
  legal_name: string;
  currency: string;
  payment_term_id: string | null;
  term_days: number | null;
  status: string;
}

export interface BankInfo {
  id: string;
  verifiedAt: string | null;
  [k: string]: unknown;
}

export interface SupplierBankInfo {
  active: BankInfo | null;
  pending: BankInfo | null;
}

/**
 * FIN's read access to SRC suppliers through the rpt.fin_supplier and rpt.fin_supplier_bank views (migration 0010).
 * FIN cannot import SRC's SupplierService: SRC -> PIM -> FIN would form a module cycle. Bank details are masked.
 */
@Injectable()
export class SupplierDirectory {
  constructor(@Inject(Db) private readonly db: Db) {}

  async row(id: string): Promise<SupplierInfo> {
    const s = await this.db.one<SupplierInfo>(`SELECT * FROM rpt.fin_supplier WHERE id = $1`, [id]);
    if (!s) throw AppError.notFound('Supplier', id);
    return s;
  }

  async bankAccount(supplierId: string): Promise<SupplierBankInfo> {
    const rows = await this.db.query<{ status: string }>(
      `SELECT * FROM rpt.fin_supplier_bank WHERE supplier_id = $1 ORDER BY verified_at NULLS LAST`,
      [supplierId],
    );
    const pick = (st: string) => {
      const r = rows.find((x) => x.status === st);
      return r ? toApi<BankInfo>(r) : null;
    };
    return { active: pick('active'), pending: pick('pending_verification') };
  }
}
