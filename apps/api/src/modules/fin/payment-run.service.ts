import { Inject, Injectable } from '@nestjs/common';
import { Decimal, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ApprovalService, type ApprovalOutcome } from '../../platform/wf/approval.service.js';
import { ApService, openAmount, type InvoiceRow } from './ap.service.js';
import type * as S from './fin.schemas.js';
import { SupplierDirectory } from './supplier-directory.js';
import { LedgerService } from './ledger.service.js';
import { PostingService } from './posting.service.js';

export const RUN_SUBJECT = 'fin.payment_run';

export type RunStatus = 'draft' | 'pending_approval' | 'approved' | 'exported' | 'confirmed' | 'cancelled';
type RunAction = 'submit' | 'approve' | 'reject' | 'export' | 'confirm' | 'cancel';
export const runLifecycle = new StateMachine<RunStatus, RunAction>('payment run', {
  submit: { from: ['draft'], to: 'pending_approval' },
  approve: { from: ['pending_approval'], to: 'approved' },
  reject: { from: ['pending_approval'], to: 'cancelled' },
  export: { from: ['approved', 'exported'], to: 'exported' },
  confirm: { from: ['exported'], to: 'confirmed' },
  cancel: { from: ['draft', 'approved', 'exported'], to: 'cancelled' },
});

function next(from: RunStatus, a: RunAction): RunStatus {
  const r = runLifecycle.transition(from, a);
  if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
  return r.value;
}

interface RunRow {
  id: string;
  run_no: string;
  legal_entity_id: string;
  bank_account_id: string;
  run_date: string;
  due_by: string;
  total_functional: string;
  approval_request_id: string | null;
  export_file_id: string | null;
  status: RunStatus;
  prepared_by: string | null;
}

interface RunLineRow {
  id: string;
  run_id: string;
  supplier_invoice_id: string;
  supplier_id: string;
  currency: string;
  amount_txn: string;
  supplier_bank_account_id: string | null;
  bank_snapshot: Record<string, unknown> | null;
  status: 'included' | 'held' | 'paid' | 'rejected';
}

/** Supplier bank changes lock the supplier out of payment runs for 24 h after verification (§4.16(c) anti-fraud). */
const BANK_LOCK_MS = 24 * 3600_000;

/**
 * Payment runs for ENZI Singapore (spec §4.16 Payments, W5 §6.5, DQ 1.8–1.10). Select due approved invoices not on
 * hold, PAYMENT_RUN approval (FC; FC then Founder above the threshold), snapshot supplier bank accounts at approval,
 * export the bank payment list (CSV through FilesService), then confirm with the bank reference: each paid line posts
 * Dr AP at the invoice rate, Cr Bank at the payment-date rate, and the realised FX gain or loss (AC-22). Lines the bank
 * rejected return to due; the rest of the run is confirmed.
 */
@Injectable()
export class PaymentRunService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(SupplierDirectory) private readonly suppliers: SupplierDirectory,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(PostingService) private readonly posting: PostingService,
    @Inject(ApService) private readonly ap: ApService,
  ) {}

  // ---------- bank accounts ----------
  async createBankAccount(v: z.infer<typeof S.BankAccountIn>) {
    await this.access.assert('fin.gl.setup', { legalEntityId: v.legalEntityId });
    return this.db.tx(async () => {
      let gl = v.glAccountId;
      if (gl) {
        const a = await getRow<{ legal_entity_id: string }>(this.db, 'fin.account', gl, 'Account');
        if (a.legal_entity_id !== v.legalEntityId)
          throw AppError.rule('FIN_ACCOUNT_NOT_IN_ENTITY', 'Account does not belong to this legal entity');
      } else gl = (await this.ledger.accountByRole(v.legalEntityId, 'bank')).id;
      const row = await insertRow(this.db, 'fin.bank_account', { ...v, glAccountId: gl });
      await this.audit.record({
        action: 'create',
        subjectType: 'fin.bank_account',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async bankAccounts(legalEntityId: string) {
    await this.access.assert('fin.ap.view', { legalEntityId });
    return this.db
      .query(`SELECT * FROM fin.bank_account WHERE legal_entity_id = $1 ORDER BY code`, [legalEntityId])
      .then(toApiAll);
  }

  // ---------- runs ----------
  /** Why a supplier cannot be paid right now (pending or freshly changed bank details), or null. */
  private async bankLock(
    supplierId: string,
  ): Promise<{ reason: string | null; active: Record<string, unknown> | null }> {
    const b = await this.suppliers.bankAccount(supplierId);
    if (b.pending) return { reason: 'supplier_bank_change_pending', active: b.active };
    if (!b.active) return { reason: 'supplier_bank_missing', active: null };
    if (b.active.verifiedAt && Date.now() - Date.parse(b.active.verifiedAt) < BANK_LOCK_MS)
      return { reason: 'supplier_bank_changed_within_24h', active: b.active };
    return { reason: null, active: b.active };
  }

  async create(v: z.infer<typeof S.PaymentRunIn>) {
    await this.access.assert('fin.ap.create', { legalEntityId: v.legalEntityId });
    const le = await this.org.legalEntity(v.legalEntityId);
    return this.db.tx(async () => {
      const bank = await getRow<{ legal_entity_id: string; status: string }>(
        this.db,
        'fin.bank_account',
        v.bankAccountId,
        'Bank account',
      );
      if (bank.legal_entity_id !== v.legalEntityId || bank.status !== 'active')
        throw AppError.rule(
          'FIN_BANK_ACCOUNT_INVALID',
          'Bank account is not an active account of this entity',
        );
      const candidates = await this.db.query<InvoiceRow>(
        `SELECT i.* FROM fin.supplier_invoice i
         WHERE i.legal_entity_id = $1 AND ($2::uuid[] IS NULL OR i.id = ANY($2::uuid[]))
           AND ($2::uuid[] IS NOT NULL OR (i.status IN ('approved','partially_paid') AND NOT i.hold AND i.due_date <= $3))
           AND NOT EXISTS (SELECT 1 FROM fin.payment_run_line l JOIN fin.payment_run r ON r.id = l.run_id
                           WHERE l.supplier_invoice_id = i.id AND l.status = 'included' AND r.status NOT IN ('confirmed','cancelled'))
         ORDER BY i.due_date, i.created_at FOR UPDATE OF i`,
        [v.legalEntityId, v.supplierInvoiceIds ?? null, v.dueBy],
      );
      if (v.supplierInvoiceIds && candidates.length !== new Set(v.supplierInvoiceIds).size)
        throw AppError.rule(
          'FIN_RUN_INVOICE_UNAVAILABLE',
          'Some invoices are not in this entity or already in a run',
        );
      const skipped: { invoiceId: string; reason: string }[] = [];
      const picked: { inv: InvoiceRow; open: Decimal }[] = [];
      for (const inv of candidates) {
        // §4.16(c): a run cannot include an unapproved invoice or one on hold.
        const reason =
          inv.status !== 'approved' && inv.status !== 'partially_paid'
            ? `invoice_${inv.status}`
            : inv.hold
              ? 'invoice_on_hold'
              : openAmount(inv).gt(0)
                ? (await this.bankLock(inv.supplier_id)).reason
                : 'nothing_open';
        if (reason) {
          if (v.supplierInvoiceIds)
            throw AppError.rule(
              'FIN_RUN_INVOICE_NOT_PAYABLE',
              `Invoice ${inv.supplier_invoice_no}: ${reason}`,
              {
                invoiceId: inv.id,
                reason,
              },
            );
          skipped.push({ invoiceId: inv.id, reason });
          continue;
        }
        picked.push({ inv, open: openAmount(inv) });
      }
      if (!picked.length)
        throw AppError.rule('FIN_RUN_EMPTY', 'No payable invoices for this run', { skipped });
      let total = Decimal.ZERO;
      for (const p of picked)
        total = total.add(
          p.open.mul(await this.org.fxRate(p.inv.currency, le.functionalCurrency, v.runDate)).round(4),
        );
      const runNo = await this.numbering.next('PAYMENT_RUN', {
        legalEntityId: v.legalEntityId,
        date: v.runDate,
      });
      const run = await insertRow(this.db, 'fin.payment_run', {
        runNo,
        legalEntityId: v.legalEntityId,
        bankAccountId: v.bankAccountId,
        runDate: v.runDate,
        dueBy: v.dueBy,
        totalFunctional: total.toFixed(4),
        preparedBy: RequestContext.userId(),
      });
      for (const p of picked)
        await insertRow(this.db, 'fin.payment_run_line', {
          runId: run.id,
          supplierInvoiceId: p.inv.id,
          supplierId: p.inv.supplier_id,
          currency: p.inv.currency,
          amountTxn: p.open.toFixed(4),
        });
      await this.audit.record({
        action: 'create',
        subjectType: RUN_SUBJECT,
        subjectId: run.id as string,
        after: { runNo, lines: picked.length, total: total.toFixed(4), skipped },
      });
      return { ...(await this.get(run.id as string, false)), skipped };
    });
  }

  async submit(id: string) {
    return this.db.tx(async () => {
      const run = await lockRow<RunRow>(this.db, 'fin.payment_run', id, 'Payment run');
      await this.access.assert('fin.ap.create', { legalEntityId: run.legal_entity_id });
      const status = next(run.status, 'submit');
      const threshold = Decimal.of(
        await this.ledger.setting(run.legal_entity_id, 'payment_run.founder_threshold'),
      );
      const policyCode = Decimal.of(run.total_functional).gt(threshold)
        ? 'PAYMENT_RUN_FOUNDER'
        : 'PAYMENT_RUN';
      // Maker-checker (§11.4 "Prepare a payment run ↔ approve it") is enforced by the approval engine.
      const req = await this.approvals.request({
        policyCode,
        subjectType: RUN_SUBJECT,
        subjectId: id,
        legalEntityId: run.legal_entity_id,
        snapshot: { runNo: run.run_no, total: run.total_functional, runDate: run.run_date },
      });
      const row = await updateRow(this.db, 'fin.payment_run', id, {
        status,
        approvalRequestId: req.id,
        preparedBy: RequestContext.userId(),
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: RUN_SUBJECT,
        subjectId: id,
        before: { status: run.status },
        after: { status, policyCode },
      });
      return { ...toApi(row), policyCode };
    });
  }

  /** `payment-runs/{id}/approve` and `/reject` (spec §8.2): a decision on the run's approval request. */
  async decide(id: string, decision: 'approve' | 'reject', comment?: string) {
    const run = await getRow<RunRow>(this.db, 'fin.payment_run', id, 'Payment run');
    await this.access.assert('fin.payment.approve', { legalEntityId: run.legal_entity_id });
    if (!run.approval_request_id || run.status !== 'pending_approval')
      throw AppError.rule('FIN_RUN_NOT_PENDING', `Payment run is ${run.status}`);
    await this.approvals.decide(run.approval_request_id, decision, comment);
    return this.get(id, false);
  }

  /** PAYMENT_RUN handler: on final approval snapshot each supplier's verified bank account (§6.5). */
  async onDecided(o: ApprovalOutcome, approved: boolean) {
    const run = await lockRow<RunRow>(this.db, 'fin.payment_run', o.subjectId, 'Payment run');
    const status = next(run.status, approved ? 'approve' : 'reject');
    if (approved) {
      const lines = await this.db.query<RunLineRow>(
        `SELECT * FROM fin.payment_run_line WHERE run_id = $1 AND status = 'included'`,
        [run.id],
      );
      for (const l of lines) {
        const lock = await this.bankLock(l.supplier_id);
        if (lock.reason)
          await updateRow(this.db, 'fin.payment_run_line', l.id, { status: 'held', holdReason: lock.reason });
        else
          await updateRow(this.db, 'fin.payment_run_line', l.id, {
            supplierBankAccountId: lock.active!.id,
            bankSnapshot: lock.active,
          });
      }
    }
    await updateRow(this.db, 'fin.payment_run', run.id, { status });
    await this.audit.record({
      action: approved ? 'approve' : 'reject',
      subjectType: RUN_SUBJECT,
      subjectId: run.id,
      before: { status: run.status },
      after: { status, comment: o.comment },
    });
    if (approved)
      await this.outbox.publish('fin.payment_run.approved', RUN_SUBJECT, run.id, {
        runNo: run.run_no,
        legalEntityId: run.legal_entity_id,
        totalFunctional: run.total_functional,
        approvedBy: o.decidedBy,
      });
  }

  /** Bank payment list [OWN DQ 1.10]. Generic CSV until the bank's format is decided; stored through FilesService. */
  async exportBankFile(id: string) {
    return this.db.tx(async () => {
      const run = await lockRow<RunRow>(this.db, 'fin.payment_run', id, 'Payment run');
      await this.access.assert('fin.ap.create', { legalEntityId: run.legal_entity_id });
      const status = next(run.status, 'export');
      const bank = await getRow<{ code: string; bank_name: string; account_no_masked: string }>(
        this.db,
        'fin.bank_account',
        run.bank_account_id,
      );
      const lines = await this.db.query<
        RunLineRow & {
          supplier_code: string;
          legal_name: string;
          supplier_invoice_no: string;
          due_date: string;
        }
      >(
        `SELECT l.*, s.supplier_code, s.legal_name, i.supplier_invoice_no, i.due_date FROM fin.payment_run_line l
         JOIN rpt.fin_supplier s ON s.id = l.supplier_id JOIN fin.supplier_invoice i ON i.id = l.supplier_invoice_id
         WHERE l.run_id = $1 AND l.status = 'included' ORDER BY s.supplier_code, i.due_date`,
        [id],
      );
      if (!lines.length) throw AppError.rule('FIN_RUN_EMPTY', 'No payable lines in this run');
      // [ASM DQ 1.10] Account numbers are masked here; the bank-specific adapter adds full numbers once a format is chosen.
      const header = [
        'run_no',
        'debit_bank',
        'debit_account',
        'line_id',
        'supplier_code',
        'payee_name',
        'invoice_no',
        'due_date',
        'currency',
        'amount',
        'payee_bank',
        'payee_account',
        'payee_swift',
        'payee_iban',
        'reference',
      ];
      const rows = lines.map((l) => {
        const b = (l.bank_snapshot ?? {}) as Record<string, string | null>;
        return [
          run.run_no,
          bank.bank_name,
          bank.account_no_masked,
          l.id,
          l.supplier_code,
          b.accountName ?? l.legal_name,
          l.supplier_invoice_no,
          l.due_date,
          l.currency,
          Decimal.of(l.amount_txn).toFixed(2),
          b.bankName ?? '',
          b.accountNoMasked ?? '',
          b.swiftBic ?? '',
          b.ibanMasked ?? '',
          `${run.run_no}/${l.supplier_invoice_no}`.slice(0, 35),
        ];
      });
      const csv = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
      const data = Buffer.from(csv, 'utf8');
      const up = await this.files.createUpload({
        originalName: `${run.run_no}-${bank.code}.csv`,
        mimeType: 'text/csv',
        sizeBytes: data.length,
        retentionClass: 'invoice_8y',
      });
      const file = up.file as { id: string; storageKey: string };
      await this.files.storage.put(file.storageKey, data);
      await this.files.confirm(file.id);
      await this.files.attach({
        fileId: file.id,
        subjectType: RUN_SUBJECT,
        subjectId: id,
        purpose: 'other',
        sortOrder: 0,
      });
      const row = await updateRow(this.db, 'fin.payment_run', id, { status, exportFileId: file.id });
      await this.audit.record({
        action: 'export',
        subjectType: RUN_SUBJECT,
        subjectId: id,
        after: { fileId: file.id, lines: lines.length },
      });
      return {
        ...toApi(row),
        file: { id: file.id, ...(await this.files.downloadUrl(file.id)) },
        lines: lines.length,
      };
    });
  }

  /** Confirm payment with the bank reference and the payment-date rate [OWN DQ 1.8]; posts realised FX (AC-22). */
  async confirm(id: string, v: z.infer<typeof S.ConfirmRunIn>) {
    return this.db.tx(async () => {
      const run = await lockRow<RunRow>(this.db, 'fin.payment_run', id, 'Payment run');
      await this.access.assert('fin.ap.create', { legalEntityId: run.legal_entity_id });
      const status = next(run.status, 'confirm');
      const le = await this.org.legalEntity(run.legal_entity_id);
      const bank = await getRow<{ gl_account_id: string }>(this.db, 'fin.bank_account', run.bank_account_id);
      const lines = await this.db.query<RunLineRow>(
        `SELECT * FROM fin.payment_run_line WHERE run_id = $1 AND status = 'included' ORDER BY created_at`,
        [id],
      );
      const unknown = v.rejectedLineIds.filter((r) => !lines.some((l) => l.id === r));
      if (unknown.length)
        throw AppError.badRequest('FIN_RUN_LINE_UNKNOWN', 'Unknown run line ids', { unknown });
      let paid = 0;
      let fxTotal = Decimal.ZERO;
      for (const l of lines) {
        if (v.rejectedLineIds.includes(l.id)) {
          await updateRow(this.db, 'fin.payment_run_line', l.id, { status: 'rejected' });
          continue;
        }
        const inv = await this.ap.invoiceRow(l.supplier_invoice_id);
        const rate = v.fxRates?.[l.currency]
          ? Decimal.of(v.fxRates[l.currency]!)
          : await this.paymentRate(l.currency, le.functionalCurrency, v.paidOn);
        const carryingRate = Decimal.of(inv.fx_rate ?? '1');
        const amount = Decimal.of(l.amount_txn);
        const fn = amount.mul(rate).round(4);
        const carrying = amount.mul(carryingRate).round(4);
        const fx = fn.sub(carrying); // positive = loss: more functional currency left the bank than AP carried
        const ref = v.lineReferences?.[l.id] ?? v.bankReference;
        const j = await this.posting.post('fin.supplier_payment.confirmed', {
          legalEntityId: run.legal_entity_id,
          date: v.paidOn,
          amounts: {
            ap: { amount, currency: l.currency, fxRate: carryingRate, functional: carrying },
            bank: { amount, currency: l.currency, fxRate: rate, functional: fn },
            fx_realised: { amount: fx, currency: le.functionalCurrency, fxRate: '1', functional: fx },
          },
          accountOverrides: { bank: bank.gl_account_id },
          dimensions: { supplierId: l.supplier_id },
          sourceType: 'fin.payment_run',
          sourceId: run.id,
          postingKey: `payment:${l.id}`,
          narration: `Payment ${run.run_no} ref ${ref} for ${inv.supplier_invoice_no}`,
        });
        await insertRow(this.db, 'fin.supplier_payment', {
          runLineId: l.id,
          paidOn: v.paidOn,
          bankReference: ref,
          currency: l.currency,
          amountTxn: amount.toFixed(4),
          fxRateOnPaymentDate: rate.toFixed(8),
          amountFunctional: fn.toFixed(4),
          carryingFunctional: carrying.toFixed(4),
          realisedFxGainLoss: fx.toFixed(4),
          journalId: j.id,
        });
        await this.ap.applySettlement(inv.id, { paid: amount });
        await updateRow(this.db, 'fin.payment_run_line', l.id, { status: 'paid' });
        fxTotal = fxTotal.add(fx);
        paid++;
      }
      const row = await updateRow(this.db, 'fin.payment_run', id, { status });
      await this.audit.record({
        action: 'state_change',
        subjectType: RUN_SUBJECT,
        subjectId: id,
        before: { status: run.status },
        after: { status, paid, rejected: v.rejectedLineIds.length, realisedFx: fxTotal.toFixed(4) },
      });
      await this.outbox.publish('fin.payment_run.confirmed', RUN_SUBJECT, id, {
        runNo: run.run_no,
        legalEntityId: run.legal_entity_id,
        paidLines: paid,
        rejectedLines: v.rejectedLineIds.length,
        realisedFxGainLoss: fxTotal.toFixed(4),
      });
      return { ...(await this.get(row.id as string, false)), realisedFxGainLoss: fxTotal.toFixed(4) };
    });
  }

  /** Payment-date rate: the bank's actual rate when recorded, otherwise the reference rate (OrgService.fxRate). */
  private async paymentRate(from: string, to: string, date: string): Promise<Decimal> {
    try {
      return await this.org.fxRate(from, to, date, 'bank_actual');
    } catch (e) {
      if (e instanceof AppError && e.code === 'FX_RATE_MISSING') return this.org.fxRate(from, to, date);
      throw e;
    }
  }

  async cancel(id: string) {
    return this.db.tx(async () => {
      const run = await lockRow<RunRow>(this.db, 'fin.payment_run', id, 'Payment run');
      await this.access.assert('fin.ap.create', { legalEntityId: run.legal_entity_id });
      const status = next(run.status, 'cancel');
      const row = await updateRow(this.db, 'fin.payment_run', id, { status });
      await this.audit.record({
        action: 'state_change',
        subjectType: RUN_SUBJECT,
        subjectId: id,
        before: { status: run.status },
        after: { status },
      });
      return toApi(row);
    });
  }

  async list(q: z.infer<typeof S.ApListQuery>) {
    const params: unknown[] = [q.legalEntityId ?? null, q.status ?? null, q.limit];
    const scope = scopeSql(await this.access.scopeFilter('fin.ap.view'), 'legal_entity_id', null, params);
    return this.db
      .query(
        `SELECT * FROM fin.payment_run WHERE ($1::uuid IS NULL OR legal_entity_id = $1) AND ($2::text IS NULL OR status = $2)
           AND ${scope} ORDER BY run_date DESC, run_no DESC LIMIT $3`,
        params,
      )
      .then(toApiAll);
  }

  async get(id: string, check = true) {
    const run = await getRow<RunRow>(this.db, 'fin.payment_run', id, 'Payment run');
    if (check) await this.access.assert('fin.ap.view', { legalEntityId: run.legal_entity_id });
    const lines = await this.db.query(
      `SELECT l.*, i.supplier_invoice_no, i.due_date, p.paid_on, p.bank_reference, p.fx_rate_on_payment_date,
              p.amount_functional, p.realised_fx_gain_loss, p.journal_id
       FROM fin.payment_run_line l JOIN fin.supplier_invoice i ON i.id = l.supplier_invoice_id
       LEFT JOIN fin.supplier_payment p ON p.run_line_id = l.id WHERE l.run_id = $1 ORDER BY l.created_at`,
      [id],
    );
    return { ...toApi(run), lines: toApiAll(lines) };
  }

  /** For the period-close checklist: runs approved or exported but not yet confirmed. */
  async openRuns(legalEntityId: string, upTo: string) {
    return this.db.query<{ id: string; run_no: string; status: string }>(
      `SELECT id, run_no, status FROM fin.payment_run WHERE legal_entity_id = $1 AND run_date <= $2
         AND status IN ('pending_approval','approved','exported')`,
      [legalEntityId, upTo],
    );
  }
}

function csvCell(v: string): string {
  // Neutralise spreadsheet formulas and quote when needed.
  const s = /^[=+\-@]/.test(v) && !/^-?\d/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
