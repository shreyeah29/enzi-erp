import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { Db } from '../../platform/db/db.js';
import { getRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import type * as S from './fin.schemas.js';

/** Journals that count in the books: posted ones, and reversed ones (their reversal is a separate posted journal). */
const COUNTED = `j.status IN ('posted','reversed')`;

const BUCKETS = [
  { code: 'current', max: 0 },
  { code: 'd1_30', max: 30 },
  { code: 'd31_60', max: 60 },
  { code: 'd61_90', max: 90 },
  { code: 'd90_plus', max: Infinity },
] as const;

const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400_000);

/** FIN reports (spec §4.16 Reports, §8.2 `/reports/*`): trial balance per entity, GL detail and AP ageing. */
@Injectable()
export class FinReportService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
  ) {}

  async trialBalance(q: z.infer<typeof S.TrialBalanceQuery>) {
    await this.access.assert('fin.report.view', { legalEntityId: q.legalEntityId });
    const le = await this.org.legalEntity(q.legalEntityId);
    const rows = await this.db.query<{
      account_id: string;
      code: string;
      name: string;
      account_type: string;
      debit: string;
      credit: string;
    }>(
      `SELECT a.id AS account_id, a.code, a.name, a.account_type, coalesce(sum(l.debit), 0) AS debit, coalesce(sum(l.credit), 0) AS credit
       FROM fin.journal_line l JOIN fin.journal_entry j ON j.id = l.journal_id JOIN fin.account a ON a.id = l.account_id
       WHERE j.legal_entity_id = $1 AND ${COUNTED} AND j.journal_date <= $2 AND ($3::date IS NULL OR j.journal_date >= $3)
       GROUP BY a.id, a.code, a.name, a.account_type ORDER BY a.code`,
      [q.legalEntityId, q.asOf, q.from ?? null],
    );
    const lines = rows.map((r) => {
      const bal = Decimal.of(r.debit).sub(r.credit);
      return {
        accountId: r.account_id,
        code: r.code,
        name: r.name,
        accountType: r.account_type,
        debit: Decimal.of(r.debit).toFixed(4),
        credit: Decimal.of(r.credit).toFixed(4),
        balanceDebit: bal.gt(0) ? bal.toFixed(4) : '0.0000',
        balanceCredit: bal.isNegative() ? bal.abs().toFixed(4) : '0.0000',
      };
    });
    const totalDebit = Decimal.sum(lines.map((l) => l.balanceDebit));
    const totalCredit = Decimal.sum(lines.map((l) => l.balanceCredit));
    return {
      legalEntityId: le.id,
      currency: le.functionalCurrency,
      from: q.from ?? null,
      asOf: q.asOf,
      lines,
      totalDebit: totalDebit.toFixed(4),
      totalCredit: totalCredit.toFixed(4),
      balanced: totalDebit.eq(totalCredit),
    };
  }

  async glDetail(q: z.infer<typeof S.GlDetailQuery>) {
    await this.access.assert('fin.report.view', { legalEntityId: q.legalEntityId });
    const a = await getRow<{ legal_entity_id: string; code: string; name: string }>(
      this.db,
      'fin.account',
      q.accountId,
      'Account',
    );
    if (a.legal_entity_id !== q.legalEntityId)
      throw AppError.rule('FIN_ACCOUNT_NOT_IN_ENTITY', 'Account does not belong to this legal entity');
    const open = await this.db.one<{ bal: string }>(
      `SELECT coalesce(sum(l.debit - l.credit), 0) AS bal FROM fin.journal_line l JOIN fin.journal_entry j ON j.id = l.journal_id
       WHERE l.account_id = $1 AND ${COUNTED} AND j.journal_date < $2`,
      [q.accountId, q.from],
    );
    const rows = await this.db.query<{
      journal_id: string;
      journal_no: string;
      journal_date: string;
      narration: string | null;
      source_type: string | null;
      source_id: string | null;
      debit: string;
      credit: string;
      txn_currency: string;
      txn_amount: string;
      fx_rate: string;
      line_role: string | null;
    }>(
      `SELECT j.id AS journal_id, j.journal_no, j.journal_date, j.narration, j.source_type, j.source_id,
              l.debit, l.credit, l.txn_currency, l.txn_amount, l.fx_rate, l.line_role
       FROM fin.journal_line l JOIN fin.journal_entry j ON j.id = l.journal_id
       WHERE l.account_id = $1 AND ${COUNTED} AND j.journal_date BETWEEN $2 AND $3
       ORDER BY j.journal_date, j.journal_no, l.line_no`,
      [q.accountId, q.from, q.to],
    );
    let running = Decimal.of(open?.bal ?? '0');
    const opening = running;
    const lines = rows.map((r) => {
      running = running.add(r.debit).sub(r.credit);
      return {
        journalId: r.journal_id,
        journalNo: r.journal_no,
        journalDate: r.journal_date,
        narration: r.narration,
        sourceType: r.source_type,
        sourceId: r.source_id,
        lineRole: r.line_role,
        debit: Decimal.of(r.debit).toFixed(4),
        credit: Decimal.of(r.credit).toFixed(4),
        txnCurrency: r.txn_currency,
        txnAmount: Decimal.of(r.txn_amount).toFixed(4),
        fxRate: r.fx_rate,
        balance: running.toFixed(4),
      };
    });
    return {
      account: { id: q.accountId, code: a.code, name: a.name },
      from: q.from,
      to: q.to,
      openingBalance: opening.toFixed(4),
      closingBalance: running.toFixed(4),
      lines,
    };
  }

  /** AP ageing by days past due (current, 1–30, 31–60, 61–90, 90+), including intercompany payables. */
  async apAgeing(q: z.infer<typeof S.AgeingQuery>) {
    await this.access.assert('fin.report.view', { legalEntityId: q.legalEntityId });
    const le = await this.org.legalEntity(q.legalEntityId);
    const items = await this.db.query<{
      kind: string;
      id: string;
      doc_no: string;
      party_id: string;
      party_name: string;
      doc_date: string;
      due_date: string;
      currency: string;
      open: string;
      rate: string | null;
    }>(
      `SELECT 'supplier_invoice' AS kind, i.id, i.supplier_invoice_no AS doc_no, i.supplier_id AS party_id, s.legal_name AS party_name,
              i.invoice_date AS doc_date, i.due_date, i.currency,
              (i.amount_total - i.amount_paid - i.amount_credited - i.amount_written_off) AS open, i.fx_rate AS rate
       FROM fin.supplier_invoice i JOIN rpt.fin_supplier s ON s.id = i.supplier_id
       WHERE i.legal_entity_id = $1 AND i.status IN ('approved','partially_paid') AND i.invoice_date <= $2
       UNION ALL
       SELECT 'intercompany', c.id, c.ic_invoice_no, c.seller_entity_id, e.name, c.invoice_date, c.invoice_date, c.currency,
              (c.total - c.amount_settled), c.buyer_fx_rate
       FROM fin.intercompany_invoice c JOIN org.legal_entity e ON e.id = c.seller_entity_id
       WHERE c.buyer_entity_id = $1 AND c.status = 'posted' AND c.invoice_date <= $2`,
      [q.legalEntityId, q.asOf],
    );
    const totals: Record<string, Decimal> = Object.fromEntries(BUCKETS.map((b) => [b.code, Decimal.ZERO]));
    const bySupplier = new Map<
      string,
      { partyId: string; partyName: string; buckets: Record<string, Decimal> }
    >();
    const lines = [];
    for (const it of items) {
      const open = Decimal.of(it.open);
      if (!open.gt(0)) continue;
      const days = daysBetween(it.due_date, q.asOf);
      const bucket = BUCKETS.find((b) => days <= b.max)!.code;
      const fn = open.mul(it.rate ?? '1').round(4);
      totals[bucket] = totals[bucket]!.add(fn);
      let s = bySupplier.get(it.party_id);
      if (!s) {
        s = {
          partyId: it.party_id,
          partyName: it.party_name,
          buckets: Object.fromEntries(BUCKETS.map((b) => [b.code, Decimal.ZERO])),
        };
        bySupplier.set(it.party_id, s);
      }
      s.buckets[bucket] = s.buckets[bucket]!.add(fn);
      lines.push({
        kind: it.kind,
        id: it.id,
        docNo: it.doc_no,
        partyId: it.party_id,
        partyName: it.party_name,
        docDate: it.doc_date,
        dueDate: it.due_date,
        daysPastDue: Math.max(days, 0),
        bucket,
        currency: it.currency,
        openTxn: open.toFixed(4),
        openFunctional: fn.toFixed(4),
      });
    }
    const fix = (m: Record<string, Decimal>) =>
      Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.toFixed(4)]));
    return {
      legalEntityId: le.id,
      currency: le.functionalCurrency,
      asOf: q.asOf,
      totals: fix(totals),
      total: Decimal.sum(Object.values(totals)).toFixed(4),
      suppliers: [...bySupplier.values()].map((s) => ({ ...s, buckets: fix(s.buckets) })),
      lines,
    };
  }
}
