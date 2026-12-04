import { Inject, Injectable, Logger } from '@nestjs/common';
import { Decimal, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import type * as S from './fin.schemas.js';
import { GST_PROVIDER, type GstProviderPort } from './gst-provider.port.js';
import { LedgerService } from './ledger.service.js';

/** What INV tells FIN before it dispatches a transfer (see TransferService.registerDispatchGuard). */
export interface DispatchCheck {
  transferId: string;
  transferNo: string;
  fromLocationId: string;
  toLocationId: string;
  legalEntityId: string;
  interGstin: boolean;
  value: string;
}

interface EwbRow {
  id: string;
  legal_entity_id: string;
  from_location_id: string;
  from_gstin: string;
  to_gstin: string;
  consignment_value: string;
  transport_mode: string;
  vehicle_no: string | null;
  distance_km: number | null;
  tax_document_id: string | null;
  status: string;
  attempts: number;
}

/**
 * GST e-invoice (IRN) and e-way bill records through the GST provider port (spec §4.16 Tax, §9.2 I7: "queue and retry;
 * block dispatch of an inter-GSTIN transfer without an e-way bill when required"). Each request is a row in
 * tax.einvoice_record / tax.eway_bill: tried at once, then by the `fin.gst_provider_queue` job with exponential
 * back-off until it succeeds or reaches `gst.max_attempts` (status `failed`, visible for Finance to retry).
 */
@Injectable()
export class GstComplianceService {
  private readonly log = new Logger('FinGst');

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(GST_PROVIDER) private readonly provider: GstProviderPort,
  ) {}

  // ---------- e-invoice ----------

  /** Queue an IRN request for a tax document (idempotent). */
  async queueEinvoice(taxDocumentId: string): Promise<void> {
    await this.db.query(
      `INSERT INTO tax.einvoice_record (id, tax_document_id) VALUES ($1, $2) ON CONFLICT (tax_document_id) DO NOTHING`,
      [uuidv7(), taxDocumentId],
    );
  }

  /** `POST /tax-documents/{id}/einvoice`: request (or re-request after failure) the IRN now. */
  async requestEinvoice(taxDocumentId: string) {
    const d = await getRow<{ legal_entity_id: string; status: string }>(
      this.db,
      'tax.tax_document',
      taxDocumentId,
      'Tax document',
    );
    await this.access.assert('fin.tax.manage', { legalEntityId: d.legal_entity_id });
    if (d.status !== 'issued') throw AppError.rule('FIN_TAX_DOC_CANCELLED', 'The tax document is cancelled');
    return this.db.tx(async () => {
      await this.queueEinvoice(taxDocumentId);
      await this.db.query(
        `UPDATE tax.einvoice_record SET status = 'pending', next_attempt_at = now(), attempts = 0, updated_at = now(),
           row_version = row_version + 1 WHERE tax_document_id = $1 AND status = 'failed'`,
        [taxDocumentId],
      );
      const r = await this.db.one<{ id: string }>(
        `SELECT id FROM tax.einvoice_record WHERE tax_document_id = $1 FOR UPDATE`,
        [taxDocumentId],
      );
      await this.tryEinvoice(r!.id);
      return toApi(await getRow(this.db, 'tax.einvoice_record', r!.id));
    });
  }

  private async tryEinvoice(id: string): Promise<boolean> {
    const r = await this.db.one<{
      status: string;
      attempts: number;
      doc_kind: string;
      doc_no: string;
      doc_date: string;
      total: string;
      buyer_gstin: string | null;
      seller_gstin: string;
      legal_entity_id: string;
    }>(
      `SELECT e.status, e.attempts, d.doc_kind, d.doc_no, d.doc_date, d.total, d.buyer_gstin, d.legal_entity_id,
              g.registration_no AS seller_gstin
       FROM tax.einvoice_record e JOIN tax.tax_document d ON d.id = e.tax_document_id
       JOIN org.tax_registration g ON g.id = d.tax_registration_id WHERE e.id = $1`,
      [id],
    );
    if (!r || r.status !== 'pending') return false;
    try {
      const res = await this.provider.generateIrn({
        sellerGstin: r.seller_gstin,
        buyerGstin: r.buyer_gstin,
        docKind: r.doc_kind,
        docNo: r.doc_no,
        docDate: r.doc_date,
        total: Decimal.of(r.total).toFixed(2),
      });
      await updateRow(this.db, 'tax.einvoice_record', id, {
        status: 'generated',
        irn: res.irn,
        ackNo: res.ackNo,
        ackDate: res.ackDate,
        signedQr: res.signedQr,
        attempts: r.attempts + 1,
        lastError: null,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'tax.einvoice_record',
        subjectId: id,
        after: { status: 'generated', irn: res.irn },
      });
      return true;
    } catch (e) {
      await this.failed('tax.einvoice_record', id, r.attempts, r.legal_entity_id, e);
      return false;
    }
  }

  private async failed(table: string, id: string, attempts: number, legalEntityId: string, e: unknown) {
    const max = Number(await this.ledger.setting(legalEntityId, 'gst.max_attempts'));
    const n = attempts + 1;
    const msg = e instanceof Error ? e.message : String(e);
    await this.db.query(
      `UPDATE ${table} SET attempts = $2::int, last_error = $3,
         status = CASE WHEN $2::int >= $4::int THEN 'failed' ELSE status END,
         next_attempt_at = now() + make_interval(mins => power(2, least($2::int, 8))::int), updated_at = now(),
         row_version = row_version + 1 WHERE id = $1`,
      [id, n, msg, max],
    );
    this.log.warn(`${table} ${id} attempt ${n} failed: ${msg}`);
  }

  // ---------- e-way bill ----------

  /**
   * `POST /eway-bills`: request an e-way bill for a stock transfer between two GSTINs before it is dispatched. The
   * provider is called at once; when it fails the request stays `pending` for the queue job, and dispatch stays blocked.
   */
  async requestEwayBill(v: z.infer<typeof S.EwayBillIn>) {
    const t = await this.db.one<{
      id: string;
      transfer_no: string;
      from_location_id: string;
      to_location_id: string;
      status: string;
    }>(`SELECT * FROM rpt.fin_transfer WHERE id = $1`, [v.transferId]);
    if (!t) throw AppError.notFound('Transfer order', v.transferId);
    const from = await this.org.location(t.from_location_id);
    const to = await this.org.location(t.to_location_id);
    await this.access.assert('fin.eway.request', { legalEntityId: from.legalEntityId, locationId: from.id });
    if (!['draft', 'approved', 'picking'].includes(t.status))
      throw AppError.rule('FIN_EWAY_TRANSFER_STATE', `Transfer ${t.transfer_no} is ${t.status}`);
    const gst = await this.db.query<{ id: string; registration_no: string }>(
      `SELECT id, registration_no FROM org.tax_registration WHERE id = ANY($1::uuid[]) AND tax_type = 'IN_GST'`,
      [[from.taxRegistrationId, to.taxRegistrationId].filter(Boolean)],
    );
    const fromG = gst.find((g) => g.id === from.taxRegistrationId);
    const toG = gst.find((g) => g.id === to.taxRegistrationId);
    if (!fromG || !toG)
      throw AppError.rule('FIN_TAX_REGISTRATION_MISSING', 'Both locations need a GST registration');
    if (fromG.id === toG.id)
      throw AppError.rule('FIN_EWAY_NOT_INTER_GSTIN', 'The transfer stays within one GSTIN');
    return this.db.tx(async () => {
      const live = await this.db.one(
        `SELECT 1 FROM tax.eway_bill WHERE source_type = 'inv.transfer_order' AND source_id = $1 AND status IN ('pending','generated')`,
        [t.id],
      );
      if (live)
        throw AppError.conflict('FIN_EWAY_EXISTS', `Transfer ${t.transfer_no} already has an e-way bill`);
      const row = await insertRow<{ id: string }>(this.db, 'tax.eway_bill', {
        legalEntityId: from.legalEntityId,
        sourceType: 'inv.transfer_order',
        sourceId: t.id,
        fromLocationId: from.id,
        toLocationId: to.id,
        fromGstin: fromG.registration_no,
        toGstin: toG.registration_no,
        consignmentValue: v.consignmentValue,
        transportMode: v.transportMode,
        vehicleNo: v.vehicleNo ?? null,
        distanceKm: v.distanceKm ?? null,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'tax.eway_bill',
        subjectId: row.id,
        after: { transferNo: t.transfer_no, value: v.consignmentValue, vehicleNo: v.vehicleNo ?? null },
      });
      await this.tryEwayBill(row.id);
      return toApi(await getRow(this.db, 'tax.eway_bill', row.id));
    });
  }

  private async tryEwayBill(id: string): Promise<boolean> {
    const r = await this.db.one<EwbRow>(`SELECT * FROM tax.eway_bill WHERE id = $1`, [id]);
    if (!r || r.status !== 'pending') return false;
    const docNo = r.tax_document_id
      ? ((
          await this.db.one<{ doc_no: string }>(`SELECT doc_no FROM tax.tax_document WHERE id = $1`, [
            r.tax_document_id,
          ])
        )?.doc_no ?? null)
      : null;
    try {
      const res = await this.provider.generateEwayBill({
        fromGstin: r.from_gstin,
        toGstin: r.to_gstin,
        docNo,
        value: Decimal.of(r.consignment_value).toFixed(2),
        vehicleNo: r.vehicle_no,
        transportMode: r.transport_mode,
        distanceKm: r.distance_km,
      });
      await updateRow(this.db, 'tax.eway_bill', id, {
        status: 'generated',
        ewbNo: res.ewbNo,
        generatedAt: res.generatedAt,
        validUntil: res.validUntil,
        attempts: r.attempts + 1,
        lastError: null,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'tax.eway_bill',
        subjectId: id,
        after: { status: 'generated', ewbNo: res.ewbNo },
      });
      return true;
    } catch (e) {
      await this.failed('tax.eway_bill', id, r.attempts, r.legal_entity_id, e);
      return false;
    }
  }

  /** Retry a failed e-way bill request (Finance). */
  async retryEwayBill(id: string) {
    const r = await getRow<{ legal_entity_id: string; status: string }>(
      this.db,
      'tax.eway_bill',
      id,
      'E-way bill',
    );
    await this.access.assert('fin.tax.manage', { legalEntityId: r.legal_entity_id });
    if (!['failed', 'pending'].includes(r.status))
      throw AppError.rule('FIN_EWAY_NOT_RETRYABLE', `E-way bill is ${r.status}`);
    return this.db.tx(async () => {
      await updateRow(this.db, 'tax.eway_bill', id, {
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(),
      });
      await this.tryEwayBill(id);
      return toApi(await getRow(this.db, 'tax.eway_bill', id));
    });
  }

  /** Attach the transfer's tax invoice to its e-way bill once the invoice is raised at dispatch. */
  async linkEwayBill(sourceType: string, sourceId: string, taxDocumentId: string) {
    await this.db.query(
      `UPDATE tax.eway_bill SET tax_document_id = $3, updated_at = now(), row_version = row_version + 1
       WHERE source_type = $1 AND source_id = $2 AND status = 'generated' AND tax_document_id IS NULL`,
      [sourceType, sourceId, taxDocumentId],
    );
  }

  /**
   * Dispatch guard registered with INV: an inter-GSTIN transfer at or above the e-way bill threshold needs a generated,
   * unexpired e-way bill. Throws `FIN_EWAY_BILL_REQUIRED` (422), which rolls the dispatch back.
   */
  async assertDispatchAllowed(c: DispatchCheck): Promise<void> {
    if (!c.interGstin) return;
    const threshold = Decimal.of(await this.ledger.setting(c.legalEntityId, 'gst.eway_threshold'));
    if (Decimal.of(c.value).lt(threshold)) return;
    const ok = await this.db.one(
      `SELECT 1 FROM tax.eway_bill WHERE source_type = 'inv.transfer_order' AND source_id = $1 AND status = 'generated'
         AND (valid_until IS NULL OR valid_until > now())`,
      [c.transferId],
    );
    if (!ok)
      throw AppError.rule(
        'FIN_EWAY_BILL_REQUIRED',
        `Transfer ${c.transferNo} moves goods between GSTINs worth ${Decimal.of(c.value).toFixed(2)}: generate the e-way bill before dispatch`,
        { transferId: c.transferId, value: c.value, threshold: threshold.toFixed(2) },
      );
  }

  // ---------- queue job ----------

  /** `fin.gst_provider_queue`: retry pending IRN and e-way bill requests that are due. */
  async processQueue(limit = 50): Promise<{ einvoices: number; ewayBills: number }> {
    const due = (table: string) =>
      this.db.query<{ id: string }>(
        `SELECT id FROM ${table} WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY next_attempt_at
         LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      );
    let einvoices = 0;
    let ewayBills = 0;
    await this.db.tx(async () => {
      for (const r of await due('tax.einvoice_record')) if (await this.tryEinvoice(r.id)) einvoices++;
      for (const r of await due('tax.eway_bill')) if (await this.tryEwayBill(r.id)) ewayBills++;
    });
    return { einvoices, ewayBills };
  }

  // ---------- queries ----------

  async einvoices(q: z.infer<typeof S.GstRecordQuery>) {
    const f = await this.access.scopeFilter('fin.tax.view');
    const p: unknown[] = [];
    const where = [scopeSql(f, 'd.legal_entity_id', 'd.location_id', p)];
    if (q.legalEntityId) where.push(`d.legal_entity_id = $${p.push(q.legalEntityId)}`);
    if (q.status) where.push(`e.status = $${p.push(q.status)}`);
    return this.db
      .query(
        `SELECT e.*, d.doc_no, d.doc_kind, d.doc_date, d.legal_entity_id FROM tax.einvoice_record e
         JOIN tax.tax_document d ON d.id = e.tax_document_id WHERE ${where.join(' AND ')} ORDER BY e.created_at DESC LIMIT 500`,
        p,
      )
      .then(toApiAll);
  }

  async ewayBills(q: z.infer<typeof S.GstRecordQuery>) {
    const f = await this.access.scopeFilter('fin.tax.view');
    const p: unknown[] = [];
    const where = [scopeSql(f, 'e.legal_entity_id', 'e.from_location_id', p)];
    if (q.legalEntityId) where.push(`e.legal_entity_id = $${p.push(q.legalEntityId)}`);
    if (q.status) where.push(`e.status = $${p.push(q.status)}`);
    if (q.sourceId) where.push(`e.source_id = $${p.push(q.sourceId)}`);
    return this.db
      .query(
        `SELECT e.* FROM tax.eway_bill e WHERE ${where.join(' AND ')} ORDER BY e.created_at DESC LIMIT 500`,
        p,
      )
      .then(toApiAll);
  }
}
