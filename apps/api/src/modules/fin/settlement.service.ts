import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import type { Period } from './close.service.js';
import type * as S from './fin.schemas.js';
import { PostingService } from './posting.service.js';

export const SETTLEMENT_SUBJECT = 'fin.settlement_batch';
export const SETTLEMENT_EVENT = 'fin.settlement.posted';

interface BatchRow {
  id: string;
  legal_entity_id: string;
  provider: string;
  provider_kind: 'gateway' | 'card' | 'upi';
  batch_ref: string;
  settlement_date: string;
  currency: string;
  bank_account_id: string | null;
  gross: string;
  fees: string;
  tax_on_fees: string;
  net: string;
  status: 'imported' | 'matched' | 'posted';
  journal_id: string | null;
}

interface ParsedLine {
  paymentRef: string;
  amount: string;
  fee: string;
  taxOnFee: string;
  txnDate: string | null;
}

const D = (v: string | null | undefined) => Decimal.of(v ?? 0);

/** Minimal RFC 4180 CSV reader (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

const MONEY = /^-?\d+(\.\d{1,4})?$/;

/**
 * Payment-gateway and card / UPI settlement reports (spec §4.16 Settlements, §5.19.2): import a provider's CSV,
 * match each line to the receipt it settles (`om.payment_intent.gateway_payment_ref` or
 * `pos.sale_payment.terminal_txn_ref`, read through rpt.fin_payment_receipt), then post: Dr bank (net),
 * Dr fees and GST on fees, Cr the clearing account the receipts were posted to.
 * [ASM] CSV columns: payment_ref, amount, fee, tax_on_fee (optional), txn_date (optional). A batch posts only when every
 * line is matched; unmatched lines are re-matched when the receipts arrive (`/settlements/{id}/match`).
 */
@Injectable()
export class SettlementService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(PostingService) private readonly posting: PostingService,
  ) {}

  private parse(csv: string): ParsedLine[] {
    const rows = parseCsv(csv.replace(/^\uFEFF/, ''));
    if (rows.length < 2)
      throw AppError.badRequest('FIN_SETTLEMENT_EMPTY', 'The settlement file has no lines');
    const head = rows[0]!.map((h) => h.trim().toLowerCase());
    const col = (name: string, required: boolean) => {
      const i = head.indexOf(name);
      if (i < 0 && required)
        throw AppError.badRequest('FIN_SETTLEMENT_COLUMNS', `Column ${name} is missing`, { header: head });
      return i;
    };
    const ref = col('payment_ref', true);
    const amount = col('amount', true);
    const fee = col('fee', true);
    const tax = col('tax_on_fee', false);
    const date = col('txn_date', false);
    return rows.slice(1).map((r, n) => {
      const get = (i: number) => (i >= 0 ? (r[i] ?? '').trim() : '');
      const line = {
        paymentRef: get(ref),
        amount: get(amount),
        fee: get(fee) || '0',
        taxOnFee: get(tax) || '0',
        txnDate: get(date) || null,
      };
      if (
        !line.paymentRef ||
        ![line.amount, line.fee, line.taxOnFee].every((v) => MONEY.test(v)) ||
        (line.txnDate && !/^\d{4}-\d{2}-\d{2}$/.test(line.txnDate))
      )
        throw AppError.badRequest('FIN_SETTLEMENT_LINE_INVALID', `Line ${n + 2} is invalid`, { line: n + 2 });
      return line;
    });
  }

  private async readFile(fileId: string): Promise<string> {
    const f = await this.db.one<{ storage_key: string; status: string }>(
      `SELECT storage_key, status FROM doc.file_object WHERE id = $1`,
      [fileId],
    );
    if (!f || f.status !== 'stored') throw AppError.rule('FILE_NOT_UPLOADED', 'Confirm the upload first');
    return (await this.files.storage.get(f.storage_key)).toString('utf8');
  }

  /** `POST /settlements/import`: the CSV as text, or an uploaded file (kept 8 years, `invoice_8y`). */
  async import(v: z.infer<typeof S.SettlementImportIn>) {
    await this.access.assert('fin.settlement.manage', { legalEntityId: v.legalEntityId });
    const csv = v.fileId ? await this.readFile(v.fileId) : v.csv!;
    const lines = this.parse(csv);
    return this.db.tx(async () => {
      const dup = await this.db.one(
        `SELECT 1 FROM fin.settlement_batch WHERE provider = $1 AND batch_ref = $2`,
        [v.provider, v.batchRef],
      );
      if (dup) throw AppError.conflict('FIN_SETTLEMENT_DUPLICATE', `Batch ${v.batchRef} is already imported`);
      if (v.bankAccountId) {
        const b = await getRow<{ legal_entity_id: string }>(
          this.db,
          'fin.bank_account',
          v.bankAccountId,
          'Bank account',
        );
        if (b.legal_entity_id !== v.legalEntityId)
          throw AppError.rule(
            'FIN_ACCOUNT_NOT_IN_ENTITY',
            'Bank account does not belong to this legal entity',
          );
      }
      let fileId = v.fileId ?? null;
      if (!fileId) {
        const data = Buffer.from(csv, 'utf8');
        const up = await this.files.createUpload({
          originalName: `settlement-${v.provider}-${v.batchRef}.csv`,
          mimeType: 'text/csv',
          sizeBytes: data.length,
          retentionClass: 'invoice_8y',
        });
        const file = up.file as { id: string; storageKey: string };
        await this.files.storage.put(file.storageKey, data);
        await this.files.confirm(file.id);
        fileId = file.id;
      }
      const gross = Decimal.sum(lines.map((l) => l.amount));
      const fees = Decimal.sum(lines.map((l) => l.fee));
      const tax = Decimal.sum(lines.map((l) => l.taxOnFee));
      const batch = await insertRow<BatchRow>(this.db, 'fin.settlement_batch', {
        legalEntityId: v.legalEntityId,
        provider: v.provider,
        providerKind: v.providerKind,
        batchRef: v.batchRef,
        settlementDate: v.settlementDate,
        currency: v.currency,
        bankAccountId: v.bankAccountId ?? null,
        gross: gross.toFixed(4),
        fees: fees.toFixed(4),
        taxOnFees: tax.toFixed(4),
        net: gross.sub(fees).sub(tax).toFixed(4),
        fileId,
        lineCount: lines.length,
      });
      let n = 0;
      for (const l of lines)
        await insertRow(this.db, 'fin.settlement_line', {
          batchId: batch.id,
          lineNo: ++n,
          paymentRef: l.paymentRef,
          txnDate: l.txnDate,
          amount: l.amount,
          fee: l.fee,
          taxOnFee: l.taxOnFee,
        });
      await this.files.attach({
        fileId,
        subjectType: SETTLEMENT_SUBJECT,
        subjectId: batch.id,
        purpose: 'other',
        sortOrder: 0,
      });
      await this.audit.record({
        action: 'create',
        subjectType: SETTLEMENT_SUBJECT,
        subjectId: batch.id,
        after: { provider: v.provider, batchRef: v.batchRef, lines: lines.length, gross: gross.toFixed(2) },
      });
      await this.matchInternal(batch.id);
      return this.get(batch.id, false);
    });
  }

  /**
   * Match the batch's open lines to receipts. A reference already matched in another complete (matched or posted)
   * batch is a duplicate [ASM]; a provider's corrected re-send of an incomplete batch can match again.
   */
  private async matchInternal(batchId: string) {
    const b = await lockRow<BatchRow>(this.db, 'fin.settlement_batch', batchId, 'Settlement batch');
    if (b.status === 'posted') return b;
    const lines = await this.db.query<{
      id: string;
      payment_ref: string;
      amount: string;
      match_status: string;
    }>(
      `SELECT id, payment_ref, amount, match_status FROM fin.settlement_line WHERE batch_id = $1 ORDER BY line_no`,
      [batchId],
    );
    for (const l of lines) {
      if (l.match_status === 'matched') continue;
      const other = await this.db.one(
        `SELECT 1 FROM fin.settlement_line l JOIN fin.settlement_batch b ON b.id = l.batch_id
         WHERE l.payment_ref = $1 AND l.match_status = 'matched' AND l.batch_id <> $2 AND b.status IN ('matched','posted')`,
        [l.payment_ref, batchId],
      );
      const rec = await this.db.one<{ source_type: string; source_id: string; amount: string }>(
        `SELECT source_type, source_id, amount FROM rpt.fin_payment_receipt WHERE payment_ref = $1 LIMIT 1`,
        [l.payment_ref],
      );
      const status = other
        ? 'duplicate'
        : !rec
          ? 'unmatched'
          : D(rec.amount).eq(l.amount)
            ? 'matched'
            : 'amount_mismatch';
      await updateRow(this.db, 'fin.settlement_line', l.id, {
        matchStatus: status,
        matchedSourceType: rec?.source_type ?? null,
        matchedSourceId: rec?.source_id ?? null,
        matchedAmount: rec?.amount ?? null,
      });
    }
    const c = await this.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM fin.settlement_line WHERE batch_id = $1 AND match_status = 'matched'`,
      [batchId],
    );
    const matched = c!.n;
    const total = lines.length;
    return updateRow<BatchRow>(this.db, 'fin.settlement_batch', batchId, {
      matchedCount: matched,
      status: matched === total ? 'matched' : 'imported',
    });
  }

  async match(id: string) {
    const b = await getRow<BatchRow>(this.db, 'fin.settlement_batch', id, 'Settlement batch');
    await this.access.assert('fin.settlement.manage', { legalEntityId: b.legal_entity_id });
    return this.db.tx(async () => {
      await this.matchInternal(id);
      return this.get(id, false);
    });
  }

  /** Post a fully matched batch: Dr bank (net) + fees + GST on fees, Cr the provider's clearing account (gross). */
  async post(id: string) {
    const b0 = await getRow<BatchRow>(this.db, 'fin.settlement_batch', id, 'Settlement batch');
    await this.access.assert('fin.settlement.manage', { legalEntityId: b0.legal_entity_id });
    return this.db.tx(async () => {
      const b = await lockRow<BatchRow>(this.db, 'fin.settlement_batch', id, 'Settlement batch');
      if (b.status === 'posted') return this.get(id, false);
      if (b.status !== 'matched')
        throw AppError.rule('FIN_SETTLEMENT_UNMATCHED', 'Every line must be matched before the batch posts', {
          batchRef: b.batch_ref,
        });
      const bankGl = b.bank_account_id
        ? (
            await this.db.one<{ gl_account_id: string }>(
              `SELECT gl_account_id FROM fin.bank_account WHERE id = $1`,
              [b.bank_account_id],
            )
          )?.gl_account_id
        : undefined;
      const j = await this.posting.post(SETTLEMENT_EVENT, {
        legalEntityId: b.legal_entity_id,
        date: b.settlement_date,
        currency: b.currency,
        amounts: {
          bank: b.net,
          settlement_fees: b.fees,
          input_tax: b.tax_on_fees,
          [`${b.provider_kind}_clearing`]: b.gross,
        },
        accountOverrides: bankGl ? { bank: bankGl } : undefined,
        dimensions: { channel: b.provider_kind === 'gateway' ? 'online' : 'store' },
        sourceType: SETTLEMENT_SUBJECT,
        sourceId: b.id,
        postingKey: `settlement:${b.id}`,
        narration: `Settlement ${b.provider} ${b.batch_ref}`,
      });
      await updateRow(this.db, 'fin.settlement_batch', id, { status: 'posted', journalId: j.id });
      await this.audit.record({
        action: 'state_change',
        subjectType: SETTLEMENT_SUBJECT,
        subjectId: id,
        before: { status: 'matched' },
        after: { status: 'posted', journalNo: j.journalNo },
      });
      return this.get(id, false);
    });
  }

  async list(q: z.infer<typeof S.SettlementListQuery>) {
    await this.access.assert('fin.settlement.view', { legalEntityId: q.legalEntityId });
    return this.db
      .query(
        `SELECT * FROM fin.settlement_batch WHERE legal_entity_id = $1 AND ($2::text IS NULL OR status = $2)
         ORDER BY settlement_date DESC, created_at DESC LIMIT 500`,
        [q.legalEntityId, q.status ?? null],
      )
      .then(toApiAll);
  }

  async get(id: string, check = true) {
    const b = await getRow<BatchRow>(this.db, 'fin.settlement_batch', id, 'Settlement batch');
    if (check) await this.access.assert('fin.settlement.view', { legalEntityId: b.legal_entity_id });
    const lines = await this.db.query(
      `SELECT * FROM fin.settlement_line WHERE batch_id = $1 ORDER BY line_no`,
      [id],
    );
    return { ...toApi(b), lines: toApiAll(lines) };
  }

  /** Close check `settlements_matched` (§6.16): batches dated up to period end are posted. */
  async closeCheck(legalEntityId: string, period: Period) {
    const open = await this.db.query<{ batch_ref: string; provider: string; status: string }>(
      `SELECT batch_ref, provider, status FROM fin.settlement_batch
       WHERE legal_entity_id = $1 AND settlement_date <= $2 AND status <> 'posted' ORDER BY settlement_date`,
      [legalEntityId, period.endDate],
    );
    return { status: open.length ? ('fail' as const) : ('pass' as const), blocking: true, detail: open };
  }
}
