import { Inject, Injectable } from '@nestjs/common';
import { Decimal, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import type * as S from './fin.schemas.js';
import { SupplierDirectory } from './supplier-directory.js';
import { LedgerService } from './ledger.service.js';
import { PostingService } from './posting.service.js';

export type InvoiceStatus = 'draft' | 'approved' | 'partially_paid' | 'paid' | 'cancelled';
type InvoiceAction = 'approve' | 'cancel' | 'part_settle' | 'settle' | 'reopen';
export const invoiceLifecycle = new StateMachine<InvoiceStatus, InvoiceAction>('supplier invoice', {
  approve: { from: ['draft'], to: 'approved' },
  cancel: { from: ['draft', 'approved'], to: 'cancelled' },
  part_settle: { from: ['approved', 'partially_paid'], to: 'partially_paid' },
  settle: { from: ['approved', 'partially_paid'], to: 'paid' },
  /** A payment rejected by the bank after confirmation is out of scope; reopen is for corrections by reversal. */
  reopen: { from: ['partially_paid', 'paid'], to: 'approved' },
});

type NoteStatus = 'draft' | 'approved' | 'cancelled';
export const debitNoteLifecycle = new StateMachine<NoteStatus, 'approve' | 'cancel'>('debit note', {
  approve: { from: ['draft'], to: 'approved' },
  cancel: { from: ['draft'], to: 'cancelled' },
});

function next<St extends string, A extends string>(m: StateMachine<St, A>, from: St, a: A): St {
  const r = m.transition(from, a);
  if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
  return r.value;
}

export interface InvoiceRow {
  id: string;
  legal_entity_id: string;
  supplier_id: string;
  supplier_invoice_no: string;
  invoice_type: string;
  invoice_date: string;
  due_date: string;
  currency: string;
  amount_net: string;
  amount_tax: string;
  amount_total: string;
  amount_paid: string;
  amount_credited: string;
  amount_written_off: string;
  fx_rate: string | null;
  hold: boolean;
  status: InvoiceStatus;
  journal_id: string | null;
  created_by: string | null;
}

interface NoteRow {
  id: string;
  debit_note_no: string;
  legal_entity_id: string;
  supplier_id: string;
  supplier_invoice_id: string | null;
  reason: string;
  note_date: string;
  currency: string;
  amount: string;
  amount_written_off: string;
  fx_rate: string | null;
  status: NoteStatus;
  created_by: string | null;
}

export const openAmount = (i: InvoiceRow): Decimal =>
  Decimal.of(i.amount_total).sub(i.amount_paid).sub(i.amount_credited).sub(i.amount_written_off);

const FREIGHT_TYPES = new Set(['freight', 'customs_broker', 'carrier']);

/**
 * Accounts payable (spec §4.16 AP, §5.19.2, W5 §6.5). Supplier invoices from factories, mills, forwarders, brokers and
 * carriers with 3-way-match reference fields (PO line, receipt, shipment line, cost charge as plain ids), due dates from
 * the supplier's payment terms, holds, and debit notes (penalties, shortages, returns, price) [OWN DQ 4.7, 5.8].
 * Approval of an invoice or debit note posts it to the ledger.
 */
@Injectable()
export class ApService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(SupplierDirectory) private readonly suppliers: SupplierDirectory,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(PostingService) private readonly posting: PostingService,
  ) {}

  // ---------- supplier invoices ----------
  async createInvoice(v: z.infer<typeof S.SupplierInvoiceIn>) {
    await this.access.assert('fin.ap.create', { legalEntityId: v.legalEntityId });
    const sup = await this.suppliers.row(v.supplierId);
    if (sup.status === 'blocked') throw AppError.rule('FIN_SUPPLIER_BLOCKED', 'Supplier is blocked');
    const currency = v.currency ?? sup.currency;
    const dueDate = v.dueDate ?? (await this.dueDate(sup.term_days, v.invoiceDate, v.legalEntityId));
    const qtyTol = Decimal.of(await this.ledger.setting(v.legalEntityId, 'ap.match_qty_tolerance_pct'));
    const priceTol = Decimal.of(await this.ledger.setting(v.legalEntityId, 'ap.match_price_tolerance_pct'));
    const lines = v.lines.map((l) => {
      const amount = Decimal.of(l.qty).mul(l.unitPrice).round(4);
      const referenced = (l.expectedUnitPrice ?? null) !== null || (l.receivedQty ?? null) !== null;
      let variance = false;
      if (l.expectedUnitPrice !== null && l.expectedUnitPrice !== undefined) {
        const exp = Decimal.of(l.expectedUnitPrice);
        const allowed = exp.mul(priceTol).div(100);
        if (Decimal.of(l.unitPrice).sub(exp).abs().gt(allowed)) variance = true;
      }
      if (l.receivedQty !== null && l.receivedQty !== undefined) {
        const rec = Decimal.of(l.receivedQty);
        if (Decimal.of(l.qty).gt(rec.add(rec.mul(qtyTol).div(100)))) variance = true;
      }
      return { ...l, amount, matchStatus: variance ? 'variance' : referenced ? 'matched' : 'unmatched' };
    });
    // [ASM] the invoice is matched only when every line is matched; any variance puts it on hold (W5 "match").
    const matchStatus = lines.some((l) => l.matchStatus === 'variance')
      ? 'variance'
      : lines.every((l) => l.matchStatus === 'matched')
        ? 'matched'
        : 'unmatched';
    const net = Decimal.sum(lines.map((l) => l.amount));
    const total = net.add(v.amountTax);
    if (!total.gt(0)) throw AppError.rule('FIN_INVOICE_ZERO', 'Invoice total must be greater than zero');
    return this.db.tx(async () => {
      const dup = await this.db.one(
        `SELECT id FROM fin.supplier_invoice WHERE supplier_id = $1 AND supplier_invoice_no = $2`,
        [v.supplierId, v.supplierInvoiceNo],
      );
      if (dup)
        throw AppError.conflict(
          'FIN_DUPLICATE_SUPPLIER_INVOICE',
          `Invoice ${v.supplierInvoiceNo} is already entered for this supplier`,
        );
      const inv = await insertRow(this.db, 'fin.supplier_invoice', {
        legalEntityId: v.legalEntityId,
        supplierId: v.supplierId,
        supplierInvoiceNo: v.supplierInvoiceNo,
        invoiceType: v.invoiceType,
        invoiceDate: v.invoiceDate,
        dueDate,
        currency,
        amountNet: net.toFixed(4),
        amountTax: Decimal.of(v.amountTax).toFixed(4),
        amountTotal: total.toFixed(4),
        matchStatus,
        hold: matchStatus === 'variance',
        holdReason: matchStatus === 'variance' ? 'match_variance' : null,
        notes: v.notes,
      });
      let no = 0;
      for (const l of lines)
        await insertRow(this.db, 'fin.supplier_invoice_line', {
          invoiceId: inv.id,
          lineNo: ++no,
          poLineId: l.poLineId,
          receiptId: l.receiptId,
          receiptLineId: l.receiptLineId,
          shipmentLineId: l.shipmentLineId,
          costChargeId: l.costChargeId,
          description: l.description,
          qty: l.qty,
          unitPrice: l.unitPrice,
          amount: l.amount.toFixed(4),
          expectedUnitPrice: l.expectedUnitPrice,
          receivedQty: l.receivedQty,
          matchStatus: l.matchStatus,
        });
      await this.audit.record({
        action: 'create',
        subjectType: 'fin.supplier_invoice',
        subjectId: inv.id as string,
        after: { ...v, total: total.toFixed(4), matchStatus, dueDate },
      });
      return this.getInvoice(inv.id as string, false);
    });
  }

  /** Due date from the supplier's payment term [ASM: invoice date + the longest days_after of the term lines]. */
  private async dueDate(
    termDays: number | null,
    invoiceDate: string,
    legalEntityId: string,
  ): Promise<string> {
    const days = termDays ?? Number(await this.ledger.setting(legalEntityId, 'ap.default_term_days'));
    return addDays(invoiceDate, Number(days));
  }

  async approveInvoice(id: string) {
    return this.db.tx(async () => {
      const inv = await lockRow<InvoiceRow>(this.db, 'fin.supplier_invoice', id, 'Supplier invoice');
      await this.access.assert('fin.ap.approve', { legalEntityId: inv.legal_entity_id });
      if (inv.created_by && inv.created_by === RequestContext.userId())
        throw AppError.forbidden('FIN_MAKER_CHECKER', 'You cannot approve an invoice you entered');
      const status = next(invoiceLifecycle, inv.status, 'approve');
      const le = await this.org.legalEntity(inv.legal_entity_id);
      const rate = await this.org.fxRate(inv.currency, le.functionalCurrency, inv.invoice_date);
      const expenseRole = FREIGHT_TYPES.has(inv.invoice_type) ? 'freight_expense' : 'purchases';
      const j = await this.posting.post('fin.supplier_invoice.approved', {
        legalEntityId: inv.legal_entity_id,
        date: inv.invoice_date,
        currency: inv.currency,
        fxRate: rate,
        amounts: { [expenseRole]: inv.amount_net, input_tax: inv.amount_tax, ap: inv.amount_total },
        dimensions: { supplierId: inv.supplier_id },
        sourceType: 'fin.supplier_invoice',
        sourceId: inv.id,
        postingKey: `ap_invoice:${inv.id}`,
        narration: `Supplier invoice ${inv.supplier_invoice_no}`,
      });
      const row = await updateRow(this.db, 'fin.supplier_invoice', id, {
        status,
        fxRate: rate.toFixed(8),
        amountFunctional: Decimal.of(inv.amount_total).mul(rate).toFixed(4),
        journalId: j.id,
        approvedBy: RequestContext.userId(),
        approvedAt: new Date(),
      });
      await this.audit.record({
        action: 'approve',
        subjectType: 'fin.supplier_invoice',
        subjectId: id,
        before: { status: inv.status },
        after: { status, journalNo: j.journalNo },
      });
      return toApi(row);
    });
  }

  async setHold(id: string, v: z.infer<typeof S.HoldIn>) {
    return this.db.tx(async () => {
      const inv = await lockRow<InvoiceRow>(this.db, 'fin.supplier_invoice', id, 'Supplier invoice');
      // [ASM] AP may put an invoice on hold; releasing a hold is a Finance Controller decision.
      await this.access.assert(v.hold ? 'fin.ap.create' : 'fin.ap.approve', {
        legalEntityId: inv.legal_entity_id,
      });
      if (inv.status === 'paid' || inv.status === 'cancelled')
        throw AppError.rule('FIN_INVOICE_CLOSED', `Invoice is ${inv.status}`);
      const row = await updateRow(this.db, 'fin.supplier_invoice', id, {
        hold: v.hold,
        holdReason: v.hold ? (v.reason ?? 'manual') : null,
      });
      await this.audit.record({
        action: 'update',
        subjectType: 'fin.supplier_invoice',
        subjectId: id,
        before: { hold: inv.hold },
        after: { hold: v.hold, reason: v.reason },
      });
      return toApi(row);
    });
  }

  async cancelInvoice(id: string, reason: string) {
    return this.db.tx(async () => {
      const inv = await lockRow<InvoiceRow>(this.db, 'fin.supplier_invoice', id, 'Supplier invoice');
      await this.access.assert(inv.status === 'draft' ? 'fin.ap.create' : 'fin.ap.approve', {
        legalEntityId: inv.legal_entity_id,
      });
      if (!openAmount(inv).eq(inv.amount_total))
        throw AppError.rule('FIN_INVOICE_SETTLED', 'Invoices with payments or credits cannot be cancelled');
      const live = await this.db.one(
        `SELECT 1 FROM fin.payment_run_line l JOIN fin.payment_run r ON r.id = l.run_id
         WHERE l.supplier_invoice_id = $1 AND l.status = 'included' AND r.status NOT IN ('confirmed','cancelled')`,
        [id],
      );
      if (live) throw AppError.rule('FIN_INVOICE_IN_RUN', 'The invoice is in an open payment run');
      const status = next(invoiceLifecycle, inv.status, 'cancel');
      if (inv.journal_id) {
        const j = await getRow<{ journal_date: string }>(this.db, 'fin.journal_entry', inv.journal_id);
        await this.ledger.reverseInternal(inv.journal_id, j.journal_date, `Invoice cancelled: ${reason}`);
      }
      const row = await updateRow(this.db, 'fin.supplier_invoice', id, { status });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'fin.supplier_invoice',
        subjectId: id,
        before: { status: inv.status },
        after: { status, reason },
      });
      return toApi(row);
    });
  }

  /** Record a settlement (payment, debit note, write-off) and move the status. Runs inside the caller's tx. */
  async applySettlement(
    id: string,
    s: { paid?: Decimal; credited?: Decimal; writtenOff?: Decimal },
  ): Promise<InvoiceRow> {
    const inv = await lockRow<InvoiceRow>(this.db, 'fin.supplier_invoice', id, 'Supplier invoice');
    const add = Decimal.sum([s.paid ?? 0, s.credited ?? 0, s.writtenOff ?? 0]);
    if (add.gt(openAmount(inv)))
      throw AppError.rule('FIN_OVER_SETTLEMENT', 'Amount exceeds the open balance of the invoice', {
        open: openAmount(inv).toFixed(4),
      });
    const remaining = openAmount(inv).sub(add);
    const status = next(invoiceLifecycle, inv.status, remaining.isZero() ? 'settle' : 'part_settle');
    const row = await updateRow<InvoiceRow>(this.db, 'fin.supplier_invoice', id, {
      amountPaid: Decimal.of(inv.amount_paid)
        .add(s.paid ?? 0)
        .toFixed(4),
      amountCredited: Decimal.of(inv.amount_credited)
        .add(s.credited ?? 0)
        .toFixed(4),
      amountWrittenOff: Decimal.of(inv.amount_written_off)
        .add(s.writtenOff ?? 0)
        .toFixed(4),
      status,
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: 'fin.supplier_invoice',
      subjectId: id,
      before: { status: inv.status },
      after: { status, open: remaining.toFixed(4) },
    });
    return row;
  }

  async invoiceRow(id: string) {
    return getRow<InvoiceRow>(this.db, 'fin.supplier_invoice', id, 'Supplier invoice');
  }

  async listInvoices(q: z.infer<typeof S.ApListQuery>) {
    const params: unknown[] = [q.legalEntityId ?? null, q.supplierId ?? null, q.status ?? null, q.limit];
    const scope = scopeSql(await this.access.scopeFilter('fin.ap.view'), 'i.legal_entity_id', null, params);
    return this.db
      .query(
        `SELECT i.*, s.legal_name AS supplier_name,
           (i.amount_total - i.amount_paid - i.amount_credited - i.amount_written_off) AS amount_open
         FROM fin.supplier_invoice i JOIN rpt.fin_supplier s ON s.id = i.supplier_id
         WHERE ($1::uuid IS NULL OR i.legal_entity_id = $1) AND ($2::uuid IS NULL OR i.supplier_id = $2)
           AND ($3::text IS NULL OR i.status = $3) AND ${scope}
         ORDER BY i.invoice_date DESC, i.created_at DESC LIMIT $4`,
        params,
      )
      .then(toApiAll);
  }

  async getInvoice(id: string, check = true) {
    const inv = await this.invoiceRow(id);
    if (check) await this.access.assert('fin.ap.view', { legalEntityId: inv.legal_entity_id });
    const lines = await this.db.query(
      `SELECT * FROM fin.supplier_invoice_line WHERE invoice_id = $1 ORDER BY line_no`,
      [id],
    );
    return { ...toApi(inv), amountOpen: openAmount(inv).toFixed(4), lines: toApiAll(lines) };
  }

  // ---------- debit notes ----------
  /** Public: PRD penalties and RTN returns to supplier create debit notes through this method. */
  async createDebitNote(v: z.infer<typeof S.DebitNoteIn>) {
    await this.access.assert('fin.ap.create', { legalEntityId: v.legalEntityId });
    const sup = await this.suppliers.row(v.supplierId);
    const currency = v.currency ?? sup.currency;
    return this.db.tx(async () => {
      if (v.supplierInvoiceId) {
        const inv = await this.invoiceRow(v.supplierInvoiceId);
        if (
          inv.supplier_id !== v.supplierId ||
          inv.legal_entity_id !== v.legalEntityId ||
          inv.currency !== currency
        )
          throw AppError.rule(
            'FIN_DEBIT_NOTE_MISMATCH',
            'Debit note must match the invoice supplier, entity and currency',
          );
        if (inv.status !== 'approved' && inv.status !== 'partially_paid')
          throw AppError.rule('FIN_INVOICE_NOT_OPEN', `Invoice is ${inv.status}`);
        if (Decimal.of(v.amount).gt(openAmount(inv)))
          throw AppError.rule('FIN_OVER_SETTLEMENT', 'Debit note exceeds the open balance of the invoice');
      }
      const no = await this.numbering.next('DEBIT_NOTE', {
        legalEntityId: v.legalEntityId,
        date: v.noteDate,
      });
      const row = await insertRow(this.db, 'fin.debit_note', { ...v, currency, debitNoteNo: no });
      await this.audit.record({
        action: 'create',
        subjectType: 'fin.debit_note',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async approveDebitNote(id: string) {
    return this.db.tx(async () => {
      const n = await lockRow<NoteRow>(this.db, 'fin.debit_note', id, 'Debit note');
      await this.access.assert('fin.ap.approve', { legalEntityId: n.legal_entity_id });
      if (n.created_by && n.created_by === RequestContext.userId())
        throw AppError.forbidden('FIN_MAKER_CHECKER', 'You cannot approve a debit note you entered');
      const status = next(debitNoteLifecycle, n.status, 'approve');
      const le = await this.org.legalEntity(n.legal_entity_id);
      // A debit note against an invoice relieves AP at the invoice's carrying rate, so no FX difference arises.
      const inv = n.supplier_invoice_id ? await this.invoiceRow(n.supplier_invoice_id) : null;
      const rate = inv?.fx_rate
        ? Decimal.of(inv.fx_rate)
        : await this.org.fxRate(n.currency, le.functionalCurrency, n.note_date);
      const j = await this.posting.post('fin.debit_note.approved', {
        legalEntityId: n.legal_entity_id,
        date: n.note_date,
        currency: n.currency,
        fxRate: rate,
        amounts: { ap: n.amount, [n.reason === 'penalty' ? 'other_income' : 'purchases']: n.amount },
        dimensions: { supplierId: n.supplier_id },
        sourceType: 'fin.debit_note',
        sourceId: n.id,
        postingKey: `debit_note:${n.id}`,
        narration: `Debit note ${n.debit_note_no} (${n.reason})`,
      });
      if (inv) await this.applySettlement(inv.id, { credited: Decimal.of(n.amount) });
      const row = await updateRow(this.db, 'fin.debit_note', id, {
        status,
        fxRate: rate.toFixed(8),
        journalId: j.id,
      });
      await this.audit.record({
        action: 'approve',
        subjectType: 'fin.debit_note',
        subjectId: id,
        before: { status: n.status },
        after: { status, journalNo: j.journalNo },
      });
      return toApi(row);
    });
  }

  async noteRow(id: string) {
    return getRow<NoteRow>(this.db, 'fin.debit_note', id, 'Debit note');
  }

  async listDebitNotes(q: z.infer<typeof S.ApListQuery>) {
    const params: unknown[] = [q.legalEntityId ?? null, q.supplierId ?? null, q.status ?? null, q.limit];
    const scope = scopeSql(await this.access.scopeFilter('fin.ap.view'), 'legal_entity_id', null, params);
    return this.db
      .query(
        `SELECT * FROM fin.debit_note WHERE ($1::uuid IS NULL OR legal_entity_id = $1) AND ($2::uuid IS NULL OR supplier_id = $2)
           AND ($3::text IS NULL OR status = $3) AND ${scope} ORDER BY note_date DESC LIMIT $4`,
        params,
      )
      .then(toApiAll);
  }

  /** Write-off of an unrecoverable debit note balance (called by the WRITE_OFF handler). */
  async writeOffNote(id: string, amount: Decimal) {
    const n = await lockRow<NoteRow>(this.db, 'fin.debit_note', id, 'Debit note');
    if (n.status !== 'approved') throw AppError.rule('FIN_NOTE_NOT_APPROVED', 'Debit note is not approved');
    if (n.supplier_invoice_id)
      throw AppError.rule('FIN_NOTE_APPLIED', 'This debit note was applied to an invoice and has no balance');
    const left = Decimal.of(n.amount).sub(n.amount_written_off);
    if (amount.gt(left)) throw AppError.rule('FIN_OVER_SETTLEMENT', 'Amount exceeds the debit note balance');
    await updateRow(this.db, 'fin.debit_note', id, {
      amountWrittenOff: amount.add(n.amount_written_off).toFixed(4),
    });
    return n;
  }
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
