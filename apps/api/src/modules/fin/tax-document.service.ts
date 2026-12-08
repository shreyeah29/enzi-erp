import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import type { OutboxEvent } from '../../platform/outbox/event-bus.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import type * as S from './fin.schemas.js';
import { GstComplianceService } from './gst-compliance.service.js';
import { LedgerService } from './ledger.service.js';
import type { MappedPosting, PostingInput } from './posting.service.js';
import { TaxConfigService } from './tax-config.service.js';

export const TAX_DOC_SUBJECT = 'tax.tax_document';
/** Number series for tax documents FIN raises itself (POS numbers its own invoices and credit notes, §10.9). */
export const ECOM_INVOICE = 'ECOM_INVOICE';
export const TRANSFER_INVOICE = 'TRANSFER_INVOICE';
/** Credit notes FIN raises against online invoices (returns and RTO), gap-free per GSTIN like ECOM_INVOICE. */
export const ECOM_CREDIT_NOTE = 'ECOM_CREDIT_NOTE';
/** Stock movement sources FIN values COGS from (INV / WMS source types, read through rpt.fin_stock_cost). */
const POS_SALE_SOURCE = 'pos.sale';
const FULFILMENT_STOCK_SOURCE = 'oms.fulfilment';
const RECEIPT_STOCK_SOURCE = 'wms.inbound_receipt';
const RETURN_STOCK_SOURCE = 'rtn.return';

type Num = Decimal | string | number;
const D = (v: Num | null | undefined) => Decimal.of(v ?? 0);
const money = (v: Decimal) => v.round(2);

/** Business date in India (the documents FIN raises are Indian GST documents). */
export const istDate = (iso: string) => new Date(Date.parse(iso) + 330 * 60_000).toISOString().slice(0, 10);

interface Gstin {
  id: string;
  legal_entity_id: string;
  registration_no: string;
  state_code: string;
}

interface DocLine {
  sourceLineId?: string | null;
  skuId?: string | null;
  description?: string | null;
  hsnCode?: string | null;
  qty: Num;
  taxable: Decimal;
  ratePct: Decimal;
  tax: Decimal;
}

interface DocDraft {
  legalEntityId: string;
  gstin: Gstin;
  locationId: string | null;
  docKind: 'tax_invoice' | 'credit_note';
  docNo: string;
  docDate: string;
  supplyType: 'b2c' | 'b2b' | 'stock_transfer';
  channel: string | null;
  buyerName?: string | null;
  buyerGstin?: string | null;
  placeOfSupplyState: string;
  sourceType: string;
  sourceId: string;
  sourceGroupId?: string | null;
  sourceEventId: string;
  originalTaxDocumentId?: string | null;
  currency: string;
  rounding?: Decimal;
  einvoiceRequired?: boolean;
  lines: DocLine[];
}

export interface TaxDocRow {
  id: string;
  doc_date: string;
  einvoice_required: boolean;
  legal_entity_id: string;
  doc_no: string;
  doc_kind: string;
  status: string;
  taxable_value: string;
  cgst: string;
  sgst: string;
  igst: string;
  rounding: string;
  total: string;
}

interface TaxTotals {
  taxable: Decimal;
  cgst: Decimal;
  sgst: Decimal;
  igst: Decimal;
  gross: Decimal;
}

// ---------- event payloads (see the producing modules' index.ts) ----------
interface PosLine {
  lineId: string;
  skuId: string;
  qty: number;
  hsnCode?: string | null;
  taxRatePct?: string;
  taxableAmount?: string;
  taxAmount: string;
  lineNet: string;
  originalSaleLineId?: string | null;
  pointsAllocatedValue?: string | null;
}
interface PosSalePayload {
  saleId: string;
  saleNo: string;
  locationId: string;
  legalEntityId: string;
  businessDate: string;
  customerId: string | null;
  invoiceNo?: string | null;
  creditNoteNo?: string | null;
  roundingAmount?: string;
  originalSourceId?: string | null;
  refundToStoreCredit?: string;
  lines: PosLine[];
  tenders?: { tenderType: string; amount: string }[];
}
interface ShippedPayload {
  fulfilmentId: string;
  fulfilmentNo: string;
  orderId: string;
  orderNo: string;
  customerId: string | null;
  fulfilmentLocationId: string;
  businessDate: string;
  lines: { orderLineId: string; skuId: string; qty: number }[];
}
/** An invoice line the credit note reverses (part of it: `qty` of the invoiced quantity). */
interface CreditLine {
  invoiceLineSourceId: string;
  qty: number;
  sourceLineId: string;
}
interface InvoiceLineRow {
  source_line_id: string | null;
  sku_id: string | null;
  hsn_code: string | null;
  qty: string;
  taxable_value: string;
  rate_pct: string;
  cgst: string;
  sgst: string;
  igst: string;
}
interface InvoiceRow extends TaxDocRow {
  location_id: string | null;
  tax_registration_id: string;
  place_of_supply_state: string;
  buyer_name: string | null;
  currency: string;
  source_group_id: string | null;
}
interface TransferPayload {
  transferNo: string;
  fromLocationId: string;
  toLocationId: string;
  legalEntityId: string;
  interGstin: boolean;
  value: string;
  lines: { lineId: string; skuId: string; qty: number | null }[];
}

/**
 * GST tax documents (spec §4.16 Tax, §5.19.3): the register of invoices and credit notes per GSTIN.
 * - POS numbers its own invoices and credit notes gap-free per GSTIN and store (§10.9); FIN registers them from
 *   `pos.sale.completed` / `pos.return.completed` and cancels them on `pos.sale.voided`.
 * - Online orders: FIN raises the GST invoice per fulfilment at dispatch (OD-30) from `om.fulfilment.shipped`,
 *   numbered from the gap-free `ECOM_INVOICE` series of the dispatching GSTIN.
 * - Inter-GSTIN stock transfers: a stock-transfer tax invoice (`TRANSFER_INVOICE` series), queued for an IRN.
 * Each method returns the PostingInput for the document's journal; PostingService posts it (or parks it).
 * Tax documents are kept 8 years from the end of the fiscal year and are never deleted (§13.4, AC-47).
 */
@Injectable()
export class TaxDocumentService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(TaxConfigService) private readonly taxConfig: TaxConfigService,
    @Inject(GstComplianceService) private readonly gst: GstComplianceService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  // =====================================================================================================
  // registration
  // =====================================================================================================

  private async gstinOf(taxRegistrationId: string | null | undefined, what: string): Promise<Gstin> {
    const g = taxRegistrationId
      ? await this.db.one<Gstin>(
          `SELECT id, legal_entity_id, registration_no, state_code FROM org.tax_registration
           WHERE id = $1 AND tax_type = 'IN_GST'`,
          [taxRegistrationId],
        )
      : null;
    if (!g)
      throw AppError.rule('FIN_TAX_REGISTRATION_MISSING', `${what} has no GST registration`, {
        taxRegistrationId: taxRegistrationId ?? null,
      });
    return g;
  }

  /** 8 years from the end of the fiscal year of the document date (§13.4). */
  private async retainUntil(legalEntityId: string, date: string): Promise<string> {
    const r = await this.db.one<{ end_date: string | null }>(
      `SELECT to_char(max(end_date), 'YYYY-MM-DD') AS end_date FROM org.fiscal_period
       WHERE legal_entity_id = $1 AND fiscal_year = (
         SELECT fiscal_year FROM org.fiscal_period WHERE legal_entity_id = $1 AND $2::date BETWEEN start_date AND end_date
         LIMIT 1)`,
      [legalEntityId, date],
    );
    if (!r?.end_date)
      throw AppError.rule('FISCAL_PERIOD_MISSING', `No fiscal period covers ${date}`, {
        legalEntityId,
        date,
      });
    const end = new Date(`${r.end_date}T00:00:00Z`);
    end.setUTCFullYear(end.getUTCFullYear() + 8);
    return end.toISOString().slice(0, 10);
  }

  async bySource(sourceType: string, sourceId: string, docKind: string): Promise<TaxDocRow | null> {
    const r = await this.db.one<TaxDocRow>(
      `SELECT * FROM tax.tax_document WHERE source_type = $1 AND source_id = $2 AND doc_kind = $3`,
      [sourceType, sourceId, docKind],
    );
    return r ?? null;
  }

  /** Split a line's tax: CGST + SGST within the state of the GSTIN, IGST otherwise. */
  private split(tax: Decimal, intra: boolean) {
    if (!intra) return { cgst: Decimal.ZERO, sgst: Decimal.ZERO, igst: money(tax) };
    const cgst = money(tax.div(2));
    return { cgst, sgst: money(tax).sub(cgst), igst: Decimal.ZERO };
  }

  /** Insert the document and its lines once per source and kind (idempotent: a redelivery returns the first one). */
  private async issue(d: DocDraft): Promise<{ doc: TaxDocRow; totals: TaxTotals }> {
    const intra = d.placeOfSupplyState === d.gstin.state_code;
    const lines = d.lines.map((l) => ({ ...l, ...this.split(l.tax, intra) }));
    const totals: TaxTotals = {
      taxable: Decimal.sum(lines.map((l) => money(l.taxable))),
      cgst: Decimal.sum(lines.map((l) => l.cgst)),
      sgst: Decimal.sum(lines.map((l) => l.sgst)),
      igst: Decimal.sum(lines.map((l) => l.igst)),
      gross: Decimal.ZERO,
    };
    totals.gross = totals.taxable.add(totals.cgst).add(totals.sgst).add(totals.igst);
    const existing = await this.bySource(d.sourceType, d.sourceId, d.docKind);
    if (existing) return { doc: existing, totals };
    const rounding = d.rounding ?? Decimal.ZERO;
    const doc = await insertRow<TaxDocRow>(this.db, 'tax.tax_document', {
      legalEntityId: d.legalEntityId,
      taxRegistrationId: d.gstin.id,
      locationId: d.locationId,
      docKind: d.docKind,
      docNo: d.docNo,
      docDate: d.docDate,
      supplyType: d.supplyType,
      channel: d.channel,
      buyerName: d.buyerName ?? null,
      buyerGstin: d.buyerGstin ?? null,
      sellerState: d.gstin.state_code,
      placeOfSupplyState: d.placeOfSupplyState,
      sourceType: d.sourceType,
      sourceId: d.sourceId,
      sourceGroupId: d.sourceGroupId ?? null,
      sourceEventId: d.sourceEventId,
      originalTaxDocumentId: d.originalTaxDocumentId ?? null,
      currency: d.currency,
      taxableValue: totals.taxable.toFixed(4),
      cgst: totals.cgst.toFixed(4),
      sgst: totals.sgst.toFixed(4),
      igst: totals.igst.toFixed(4),
      rounding: rounding.toFixed(4),
      total: totals.gross.add(rounding).toFixed(4),
      einvoiceRequired: d.einvoiceRequired ?? false,
      retainUntil: await this.retainUntil(d.legalEntityId, d.docDate),
    });
    let n = 0;
    for (const l of lines)
      await insertRow(this.db, 'tax.tax_document_line', {
        taxDocumentId: doc.id,
        lineNo: ++n,
        sourceLineId: l.sourceLineId ?? null,
        skuId: l.skuId ?? null,
        description: l.description ?? null,
        hsnCode: l.hsnCode ?? null,
        qty: String(l.qty),
        taxableValue: money(l.taxable).toFixed(4),
        ratePct: l.ratePct.toFixed(4),
        cgst: l.cgst.toFixed(4),
        sgst: l.sgst.toFixed(4),
        igst: l.igst.toFixed(4),
      });
    await this.audit.record({
      action: 'create',
      subjectType: TAX_DOC_SUBJECT,
      subjectId: doc.id,
      after: {
        docKind: d.docKind,
        docNo: d.docNo,
        total: doc.total,
        source: `${d.sourceType}:${d.sourceId}`,
      },
    });
    if (doc.einvoice_required) await this.gst.queueEinvoice(doc.id);
    // Back-link for the source module (POS sale, OMS fulfilment): FIN does not depend on them, they listen.
    await this.outbox.publish('fin.tax_document.issued', TAX_DOC_SUBJECT, doc.id, {
      taxDocumentId: doc.id,
      docKind: d.docKind,
      docNo: d.docNo,
      sourceType: d.sourceType,
      sourceId: d.sourceId,
      legalEntityId: d.legalEntityId,
    });
    return { doc, totals };
  }

  /**
   * Net value of the stock movements recorded for source documents (negative = goods out), as INV valued them
   * (weighted average at the time of the movement, [ASM OD-45]). COGS and its reversal post at exactly this value.
   */
  async stockValue(sources: { type: string; id: string }[], movementTypes?: string[]): Promise<Decimal> {
    if (!sources.length) return Decimal.ZERO;
    const r = await this.db.one<{ v: string }>(
      `SELECT coalesce(sum(value), 0)::text AS v FROM rpt.fin_stock_cost
       WHERE (source_type, source_id) IN (SELECT * FROM unnest($1::text[], $2::uuid[]))
         AND ($3::text[] IS NULL OR movement_type = ANY($3::text[]))`,
      [sources.map((x) => x.type), sources.map((x) => x.id), movementTypes ?? null],
    );
    return D(r?.v);
  }

  /** COGS for goods out (Dr COGS, Cr inventory): the absolute value of the outbound movements. */
  private async cogsAmounts(source: { type: string; id: string }, movementType: string) {
    const v = (await this.stockValue([source], [movementType])).neg();
    return { cogs: v.toFixed(4), inventory: v.toFixed(4) };
  }

  private gstAmounts(t: TaxTotals) {
    return {
      output_cgst: t.cgst.toFixed(4),
      output_sgst: t.sgst.toFixed(4),
      output_igst: t.igst.toFixed(4),
    };
  }

  // ---------- POS (§6.7) ----------

  /** `pos.sale.completed`: register the POS invoice; journal Dr tenders, Cr revenue + output GST. */
  async fromPosSale(e: OutboxEvent): Promise<PostingInput | null> {
    const p = e.payload as unknown as PosSalePayload;
    if (!p.invoiceNo || !p.lines?.length) return null;
    const loc = await this.org.location(p.locationId);
    const gstin = await this.gstinOf(loc.taxRegistrationId, `Store ${loc.code}`);
    const rounding = D(p.roundingAmount);
    const { doc, totals } = await this.issue({
      legalEntityId: p.legalEntityId,
      gstin,
      locationId: p.locationId,
      docKind: 'tax_invoice',
      docNo: p.invoiceNo,
      docDate: p.businessDate,
      supplyType: 'b2c',
      channel: 'store',
      placeOfSupplyState: loc.stateCode ?? gstin.state_code, // over-the-counter sale: the store's state
      sourceType: 'pos.sale',
      sourceId: p.saleId,
      sourceEventId: e.id,
      currency: 'INR',
      rounding,
      lines: p.lines.map((l) => ({
        sourceLineId: l.lineId,
        skuId: l.skuId,
        hsnCode: l.hsnCode ?? null,
        qty: l.qty,
        taxable: D(l.taxableAmount ?? D(l.lineNet).sub(l.taxAmount)),
        ratePct: D(l.taxRatePct),
        tax: D(l.taxAmount),
      })),
    });
    if (doc.status === 'cancelled') return null; // voided before the journal could post
    const amounts: Record<string, string> = {
      revenue: totals.taxable.toFixed(4),
      ...this.gstAmounts(totals),
      cash_rounding: rounding.toFixed(4),
      // §6.7 / §5.10.4: Dr COGS, Cr inventory at the value of the `sale` movements.
      ...(await this.cogsAmounts({ type: POS_SALE_SOURCE, id: p.saleId }, 'sale')),
    };
    let tendered = Decimal.ZERO;
    for (const t of p.tenders ?? []) {
      const role = `tender_${t.tenderType}`;
      amounts[role] = D(amounts[role]).add(t.amount).toFixed(4);
      tendered = tendered.add(t.amount);
    }
    // An exchange: the part of the bill settled by the returned goods' credit (see fromPosReturn).
    amounts.exchange_clearing = totals.gross.add(rounding).sub(tendered).toFixed(4);
    return {
      legalEntityId: p.legalEntityId,
      date: p.businessDate,
      amounts,
      dimensions: { locationId: p.locationId, channel: 'store', customerId: p.customerId },
      sourceType: TAX_DOC_SUBJECT,
      sourceId: doc.id,
      narration: `POS invoice ${p.invoiceNo} (${p.saleNo})`,
    };
  }

  /**
   * `pos.return.completed`: register the credit note against the original invoice. Journal: Dr sales returns and
   * output GST, Cr store credit (the refund, DQ 9.6), Cr points liability (the points share restored) and Cr exchange
   * clearing for the credit used on the new lines of an exchange.
   */
  async fromPosReturn(e: OutboxEvent): Promise<PostingInput | null> {
    const p = e.payload as unknown as PosSalePayload;
    if (!p.creditNoteNo || !p.lines?.length) return null;
    const loc = await this.org.location(p.locationId);
    const gstin = await this.gstinOf(loc.taxRegistrationId, `Store ${loc.code}`);
    const original = p.originalSourceId
      ? await this.bySource('pos.sale', p.originalSourceId, 'tax_invoice')
      : null;
    const origLines = original
      ? await this.db.query<{ source_line_id: string; hsn_code: string | null; rate_pct: string }>(
          `SELECT source_line_id, hsn_code, rate_pct FROM tax.tax_document_line WHERE tax_document_id = $1`,
          [original.id],
        )
      : [];
    const { doc, totals } = await this.issue({
      legalEntityId: p.legalEntityId,
      gstin,
      locationId: p.locationId,
      docKind: 'credit_note',
      docNo: p.creditNoteNo,
      docDate: p.businessDate,
      supplyType: 'b2c',
      channel: 'store',
      placeOfSupplyState: loc.stateCode ?? gstin.state_code,
      sourceType: 'pos.sale',
      sourceId: p.saleId,
      sourceEventId: e.id,
      originalTaxDocumentId: original?.id ?? null,
      currency: 'INR',
      lines: p.lines.map((l) => {
        const o = origLines.find((x) => x.source_line_id === l.originalSaleLineId);
        const taxable = D(l.lineNet).sub(l.taxAmount);
        return {
          sourceLineId: l.lineId,
          skuId: l.skuId,
          hsnCode: o?.hsn_code ?? null,
          qty: l.qty,
          taxable,
          ratePct: o
            ? D(o.rate_pct)
            : taxable.isZero()
              ? Decimal.ZERO
              : D(l.taxAmount).mul(100).div(taxable).round(2),
          tax: D(l.taxAmount),
        };
      }),
    });
    const refund = D(p.refundToStoreCredit);
    const points = Decimal.sum(p.lines.map((l) => D(l.pointsAllocatedValue).abs()));
    // §5.10.4 "COGS reversal": the returned goods are back on stock (damaged ones too, in damaged status) at the value
    // of the `sale_return` movements: Dr inventory, Cr COGS.
    const restocked = await this.stockValue([{ type: POS_SALE_SOURCE, id: p.saleId }], ['sale_return']);
    return {
      legalEntityId: p.legalEntityId,
      date: p.businessDate,
      amounts: {
        sales_returns: totals.taxable.toFixed(4),
        ...this.gstAmounts(totals),
        store_credit_liability: refund.toFixed(4),
        points_liability: points.toFixed(4),
        exchange_clearing: totals.gross.sub(refund).sub(points).toFixed(4),
        inventory: restocked.toFixed(4),
        cogs: restocked.toFixed(4),
      },
      dimensions: { locationId: p.locationId, channel: 'store', customerId: p.customerId },
      sourceType: TAX_DOC_SUBJECT,
      sourceId: doc.id,
      narration: `POS credit note ${p.creditNoteNo} (${p.saleNo})`,
    };
  }

  /** `pos.sale.voided` (§6.7 Void): the tax document is cancelled and its journal reversed. */
  async onPosVoided(e: OutboxEvent): Promise<void> {
    const p = e.payload as { saleId: string };
    const doc = await this.bySource('pos.sale', p.saleId, 'tax_invoice');
    if (!doc || doc.status === 'cancelled') return;
    await updateRow(this.db, 'tax.tax_document', doc.id, {
      status: 'cancelled',
      cancelledAt: new Date(),
      cancelReason: 'POS sale voided',
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: TAX_DOC_SUBJECT,
      subjectId: doc.id,
      before: { status: 'issued' },
      after: { status: 'cancelled', reason: 'POS sale voided' },
    });
    const j = await this.db.one<{ id: string }>(
      `SELECT id FROM fin.journal_entry WHERE source_type = $1 AND source_id = $2 AND status = 'posted' AND kind = 'auto'`,
      [TAX_DOC_SUBJECT, doc.id],
    );
    if (j)
      await this.ledger.reverseInternal(j.id, istDate(e.occurredAt), 'POS sale voided', `void:${doc.id}`);
  }

  // ---------- online orders (§6.8) ----------

  /** `om.order.paid`: the captured payment is a customer advance until the invoice at dispatch. */
  async fromOrderPaid(e: OutboxEvent): Promise<PostingInput | null> {
    const p = e.payload as {
      orderId: string;
      orderNo: string;
      customerId: string | null;
      amount: string;
      currency: string;
      lines: { locationId: string | null }[];
      /** `exchange`: a replacement order released by RTN, paid by the returned goods (§6.9), not by the gateway. */
      settlement?: string;
      locationId?: string | null;
      exchangeReturnNo?: string | null;
    };
    // The event carries the lines as they were before allocation; the fulfilment location is read back.
    const locationId =
      p.lines.find((l) => l.locationId)?.locationId ??
      p.locationId ??
      (
        await this.db.one<{ fulfilment_location_id: string }>(
          `SELECT fulfilment_location_id FROM rpt.fin_online_order_line
           WHERE order_id = $1 AND fulfilment_location_id IS NOT NULL LIMIT 1`,
          [p.orderId],
        )
      )?.fulfilment_location_id;
    if (!locationId) return null;
    const loc = await this.org.location(locationId);
    // §6.9 exchange: the credit note of the returned units credits exchange clearing (fromOnlineReturn); the value is
    // applied here as the replacement's payment, so it is an advance until the replacement's invoice at dispatch.
    const exchange = p.settlement === 'exchange';
    return {
      legalEntityId: loc.legalEntityId,
      date: istDate(e.occurredAt),
      currency: p.currency,
      amounts: {
        [exchange ? 'exchange_clearing' : 'gateway_clearing']: p.amount,
        customer_advance: p.amount,
      },
      dimensions: { channel: 'online', customerId: p.customerId },
      sourceType: 'om.online_order',
      sourceId: p.orderId,
      narration: exchange
        ? `Exchange order ${p.orderNo} paid by return ${p.exchangeReturnNo ?? ''}`.trim()
        : `Online order ${p.orderNo} paid`,
    };
  }

  /**
   * `om.fulfilment.shipped`: raise the GST tax invoice for the shipped lines (ECOM_INVOICE series of the dispatching
   * GSTIN), place of supply = ship-to state. The order's shipping charge goes on its first invoice, tax-inclusive at
   * the highest line rate [ASM OD-30: composite supply, principal supply rate]. Journal: Dr customer advance,
   * Cr revenue, shipping income and output GST.
   */
  async fromShipment(e: OutboxEvent): Promise<PostingInput | null> {
    const p = e.payload as unknown as ShippedPayload;
    if (!p.lines?.length) return null;
    const loc = await this.org.location(p.fulfilmentLocationId);
    const gstin = await this.gstinOf(loc.taxRegistrationId, `Location ${loc.code}`);
    let doc = await this.bySource('om.fulfilment', p.fulfilmentId, 'tax_invoice');
    const order = await this.db.one<{
      ship_to_name: string;
      place_of_supply_state: string;
      currency: string;
      shipping_charge: string;
    }>(`SELECT * FROM rpt.fin_online_order WHERE id = $1`, [p.orderId]);
    if (!order) throw AppError.notFound('Online order', p.orderId);
    const rows = await this.db.query<{
      id: string;
      sku_id: string;
      qty: number;
      tax_rate_pct: string;
      tax_amount: string;
      line_total: string;
      hsn_code: string | null;
    }>(
      `SELECT l.*, t.hsn_code FROM rpt.fin_online_order_line l LEFT JOIN rpt.fin_sku_tax t ON t.sku_id = l.sku_id
       WHERE l.id = ANY($1::uuid[])`,
      [p.lines.map((l) => l.orderLineId)],
    );
    const lines: DocLine[] = rows.map((r) => ({
      sourceLineId: r.id,
      skuId: r.sku_id,
      hsnCode: r.hsn_code,
      qty: r.qty,
      taxable: D(r.line_total).sub(r.tax_amount),
      ratePct: D(r.tax_rate_pct),
      tax: D(r.tax_amount),
    }));
    const firstForOrder = !(await this.db.one(
      `SELECT 1 FROM tax.tax_document WHERE source_group_id = $1 AND source_type = 'om.fulfilment' AND source_id <> $2`,
      [p.orderId, p.fulfilmentId],
    ));
    let shippingTaxable = Decimal.ZERO;
    if (firstForOrder && D(order.shipping_charge).gt(0)) {
      const rate = lines.reduce((m, l) => Decimal.max(m, l.ratePct), Decimal.ZERO);
      const gross = D(order.shipping_charge);
      shippingTaxable = money(gross.div(Decimal.of(1).add(rate.div(100))));
      lines.push({
        description: 'Shipping',
        hsnCode: '996812', // SAC: courier services [ASM]
        qty: 1,
        taxable: shippingTaxable,
        ratePct: rate,
        tax: gross.sub(shippingTaxable),
      });
    }
    let totals: TaxTotals;
    if (!doc) {
      const docNo = await this.numbering.next(ECOM_INVOICE, {
        legalEntityId: loc.legalEntityId,
        taxRegistrationId: gstin.id,
        date: p.businessDate,
      });
      ({ doc, totals } = await this.issue({
        legalEntityId: loc.legalEntityId,
        gstin,
        locationId: loc.id,
        docKind: 'tax_invoice',
        docNo,
        docDate: p.businessDate,
        supplyType: 'b2c',
        channel: 'online',
        buyerName: order.ship_to_name,
        placeOfSupplyState: order.place_of_supply_state,
        sourceType: 'om.fulfilment',
        sourceId: p.fulfilmentId,
        sourceGroupId: p.orderId,
        sourceEventId: e.id,
        currency: order.currency,
        lines,
      }));
    } else {
      totals = await this.totalsOf(doc);
      shippingTaxable = D(
        (
          await this.db.one<{ v: string }>(
            `SELECT coalesce(sum(taxable_value), 0) AS v FROM tax.tax_document_line WHERE tax_document_id = $1 AND sku_id IS NULL`,
            [doc.id],
          )
        )?.v,
      );
    }
    return {
      legalEntityId: loc.legalEntityId,
      date: p.businessDate,
      currency: order.currency,
      amounts: {
        customer_advance: D(doc.total).toFixed(4),
        revenue: totals.taxable.sub(shippingTaxable).toFixed(4),
        shipping_income: shippingTaxable.toFixed(4),
        ...this.gstAmounts(totals),
        // §6.8: Dr COGS, Cr inventory at the value of the fulfilment's `online_dispatch` movements.
        ...(await this.cogsAmounts({ type: FULFILMENT_STOCK_SOURCE, id: p.fulfilmentId }, 'online_dispatch')),
      },
      dimensions: { locationId: loc.id, channel: 'online', customerId: p.customerId },
      sourceType: TAX_DOC_SUBJECT,
      sourceId: doc.id,
      narration: `Online invoice ${doc.doc_no} (${p.orderNo} / ${p.fulfilmentNo})`,
    };
  }

  /**
   * `om.order_line.cancelled` with a refund: the refunded part of the advance is released (§6.8). Store credit
   * (OD-09 default): Dr customer advance, Cr store credit liability; a refund to the original method: Cr gateway
   * clearing. OMS publishes one event per cancelled line, each carrying the whole cancellation's refund, so the journal
   * is keyed to the cancellation and posts once. Posted in the entity that booked the advance.
   */
  async fromOrderCancelled(e: OutboxEvent): Promise<PostingInput | null> {
    const p = e.payload as {
      orderId: string;
      orderNo?: string;
      customerId?: string | null;
      cancellationId?: string;
      refund?: { method?: string | null; amount?: string | null };
    };
    const method = p.refund?.method;
    const amount = D(p.refund?.amount);
    if (!p.cancellationId || !method || !amount.gt(0)) return null;
    const advance = await this.db.one<{ legal_entity_id: string; currency: string }>(
      `SELECT legal_entity_id, currency FROM fin.journal_entry
       WHERE event_type = 'om.order.paid' AND source_type = 'om.online_order' AND source_id = $1 AND kind = 'auto'
       ORDER BY created_at LIMIT 1`,
      [p.orderId],
    );
    if (!advance) {
      const parked = await this.db.one(
        `SELECT 1 FROM fin.unposted_event WHERE event_type = 'om.order.paid' AND status = 'pending'
           AND payload->'event'->>'aggregateId' = $1`,
        [p.orderId],
      );
      if (parked)
        throw AppError.rule('FIN_SOURCE_NOT_POSTED', 'The order advance has not posted yet', {
          orderId: p.orderId,
        });
      return null; // no advance was booked for this order: nothing to release
    }
    const order = await this.db.one<{ currency: string }>(
      `SELECT currency FROM rpt.fin_online_order WHERE id = $1`,
      [p.orderId],
    );
    const credit = method === 'store_credit' ? 'store_credit_liability' : 'gateway_clearing';
    return {
      legalEntityId: advance.legal_entity_id,
      date: istDate(e.occurredAt),
      currency: order?.currency ?? advance.currency,
      amounts: { customer_advance: amount.toFixed(4), [credit]: amount.toFixed(4) },
      dimensions: { channel: 'online', customerId: p.customerId ?? null },
      sourceType: 'om.cancellation',
      sourceId: p.cancellationId,
      postingKey: `om.cancellation:${p.cancellationId}`,
      narration: `Online order ${p.orderNo ?? p.orderId} cancellation refund (${method})`,
    };
  }

  /**
   * The online invoice a credit note reverses. Every shipped fulfilment gets one, so until it exists (its
   * `om.fulfilment.shipped` delivery is parked, retrying or not yet run) the credit note waits (parkable). null only
   * when FIN deliberately raised none for the shipment (its event was ignored): nothing to reverse.
   */
  private async onlineInvoice(fulfilmentId: string): Promise<InvoiceRow | null> {
    const inv = await this.db.one<InvoiceRow>(
      `SELECT * FROM tax.tax_document WHERE source_type = 'om.fulfilment' AND source_id = $1 AND doc_kind = 'tax_invoice'`,
      [fulfilmentId],
    );
    if (inv) return inv;
    const ignored = await this.db.one(
      `SELECT 1 FROM fin.unposted_event WHERE event_type = 'om.fulfilment.shipped' AND status = 'ignored'
         AND payload->'event'->>'aggregateId' = $1`,
      [fulfilmentId],
    );
    if (ignored) return null;
    throw AppError.rule('FIN_SOURCE_NOT_POSTED', 'The online invoice has not been raised yet', {
      fulfilmentId,
    });
  }

  /**
   * GST credit note against an online invoice (§6.9 "credit note (GST)", §4.12 RTO): the returned share of each
   * invoice line (qty / invoiced qty of its taxable value and tax), same GSTIN, place of supply and rates as the
   * invoice, numbered from the gap-free ECOM_CREDIT_NOTE series of that GSTIN. Idempotent per source document.
   * Returns the document and, per credited line, its gross value.
   */
  private async onlineCreditNote(
    inv: InvoiceRow,
    v: { sourceType: string; sourceId: string; sourceEventId: string; date: string; lines: CreditLine[] },
  ): Promise<{ doc: TaxDocRow; totals: TaxTotals; gross: Map<string, Decimal> }> {
    const invLines = await this.db.query<InvoiceLineRow>(
      `SELECT source_line_id, sku_id, hsn_code, qty, taxable_value, rate_pct, cgst, sgst, igst
       FROM tax.tax_document_line WHERE tax_document_id = $1 AND sku_id IS NOT NULL ORDER BY line_no`,
      [inv.id],
    );
    const lines: DocLine[] = [];
    const gross = new Map<string, Decimal>();
    for (const c of v.lines) {
      const il = invLines.find((x) => x.source_line_id === c.invoiceLineSourceId);
      if (!il || !(c.qty > 0)) continue;
      const share = Decimal.min(D(c.qty), D(il.qty)).div(il.qty);
      const taxable = money(D(il.taxable_value).mul(share));
      const tax = money(D(il.cgst).add(il.sgst).add(il.igst).mul(share));
      lines.push({
        sourceLineId: c.sourceLineId,
        skuId: il.sku_id,
        hsnCode: il.hsn_code,
        qty: c.qty,
        taxable,
        ratePct: D(il.rate_pct),
        tax,
      });
      gross.set(c.sourceLineId, taxable.add(tax));
    }
    const existing = await this.bySource(v.sourceType, v.sourceId, 'credit_note');
    if (existing) return { doc: existing, totals: await this.totalsOf(existing), gross };
    if (!lines.length)
      throw AppError.rule('FIN_CREDIT_NOTE_EMPTY', `Nothing on invoice ${inv.doc_no} to credit`, {
        invoiceId: inv.id,
      });
    const gstin = await this.gstinOf(inv.tax_registration_id, `Invoice ${inv.doc_no}`);
    const docNo = await this.numbering.next(ECOM_CREDIT_NOTE, {
      legalEntityId: inv.legal_entity_id,
      taxRegistrationId: gstin.id,
      date: v.date,
    });
    const r = await this.issue({
      legalEntityId: inv.legal_entity_id,
      gstin,
      locationId: inv.location_id,
      docKind: 'credit_note',
      docNo,
      docDate: v.date,
      supplyType: 'b2c',
      channel: 'online',
      buyerName: inv.buyer_name,
      placeOfSupplyState: inv.place_of_supply_state,
      sourceType: v.sourceType,
      sourceId: v.sourceId,
      // The online order, as on its invoices: order-level queries see the invoice and its credit notes together.
      sourceGroupId: inv.source_group_id,
      sourceEventId: v.sourceEventId,
      originalTaxDocumentId: inv.id,
      currency: inv.currency,
      lines,
    });
    return { ...r, gross };
  }

  /**
   * `rtn.return.completed` for an online return. RTN publishes one event per document the goods were sold on (the
   * fulfilment), carrying the accepted (credited or exchanged) lines. Two journals:
   * 1. The GST credit note against that fulfilment's invoice (§6.9 "RTN → FIN: credit note (GST) + journals"):
   *    Dr sales returns + output GST; Cr store credit liability for the refund RTN issued (DQ 9.6) and Cr exchange
   *    clearing for exchanged units, whose value pays the replacement order (see fromOrderPaid). The credit note is
   *    keyed to the return's first line on that invoice ([ASM] one credit note per return and original invoice).
   * 2. §5.10.4 "COGS reversal": the goods restocked after inspection go back to inventory at the value INV recorded
   *    (the return receipt's `sale_return` movements less the rejected units sent back, `return_inspection` out):
   *    Dr inventory, Cr COGS, once per return.
   * Store returns are credited and reversed from `pos.return.completed`.
   */
  async fromOnlineReturn(e: OutboxEvent): Promise<MappedPosting> {
    const p = e.payload as {
      returnId?: string;
      channel?: string;
      customerId?: string | null;
      originalSourceType?: string;
      originalSourceId?: string;
      lines?: {
        returnLineId: string;
        originalLineId: string | null;
        qty: number;
        creditAmount: string;
        exchanged?: boolean;
      }[];
    };
    if (p.channel !== 'online' || !p.returnId) return null;
    const r = await this.db.one<{
      id: string;
      return_no: string;
      location_id: string | null;
      receipt_id: string | null;
    }>(`SELECT id, return_no, location_id, receipt_id FROM rpt.fin_return WHERE id = $1`, [p.returnId]);
    if (!r) return null;
    const out: PostingInput[] = [];

    const credited = (p.lines ?? []).filter((l) => l.originalLineId && l.qty > 0);
    const inv =
      p.originalSourceType === 'om.fulfilment' && p.originalSourceId && credited.length
        ? await this.onlineInvoice(p.originalSourceId)
        : null;
    if (inv) {
      const date = istDate(e.occurredAt);
      const { doc, totals, gross } = await this.onlineCreditNote(inv, {
        sourceType: 'rtn.return_line',
        sourceId: credited[0]!.returnLineId,
        sourceEventId: e.id,
        date,
        lines: credited.map((l) => ({
          invoiceLineSourceId: l.originalLineId!,
          qty: l.qty,
          sourceLineId: l.returnLineId,
        })),
      });
      // RTN's refund is exactly what the store-credit ledger received; paise of proration go to rounding.
      const refund = Decimal.sum(credited.filter((l) => !l.exchanged).map((l) => D(l.creditAmount)));
      const exchanged = Decimal.sum(
        credited.filter((l) => l.exchanged).map((l) => gross.get(l.returnLineId) ?? Decimal.ZERO),
      );
      out.push({
        legalEntityId: inv.legal_entity_id,
        date: doc.doc_date,
        currency: inv.currency,
        amounts: {
          sales_returns: totals.taxable.toFixed(4),
          ...this.gstAmounts(totals),
          store_credit_liability: refund.toFixed(4),
          exchange_clearing: exchanged.toFixed(4),
        },
        dimensions: { locationId: inv.location_id, channel: 'online', customerId: p.customerId ?? null },
        sourceType: TAX_DOC_SUBJECT,
        sourceId: doc.id,
        postingKey: `credit_note:${doc.id}`,
        narration: `Online credit note ${doc.doc_no} (return ${r.return_no} of invoice ${inv.doc_no})`,
      });
    }

    if (r.receipt_id && r.location_id) {
      const restocked = await this.stockValue([
        { type: RECEIPT_STOCK_SOURCE, id: r.receipt_id },
        { type: RETURN_STOCK_SOURCE, id: r.id },
      ]);
      if (!restocked.isZero()) {
        const loc = await this.org.location(r.location_id);
        out.push({
          legalEntityId: loc.legalEntityId,
          date: istDate(e.occurredAt),
          amounts: { inventory: restocked.toFixed(4), cogs: restocked.toFixed(4) },
          dimensions: { locationId: loc.id, channel: 'online', customerId: p.customerId ?? null },
          sourceType: RETURN_STOCK_SOURCE,
          sourceId: r.id,
          postingKey: `rtn.return:${r.id}:cogs`,
          narration: `Online return ${r.return_no} restocked`,
        });
      }
    }
    return out;
  }

  /**
   * `om.fulfilment.rto_received`: the parcel is back at the warehouse (DQ 9.9). Two journals:
   * 1. The parcel is back on stock (`rto_receipt`): Dr inventory, Cr COGS.
   * 2. The sale did not happen: a GST credit note against the fulfilment's invoice for the returned lines, with the
   *    refund OMS recorded for them (OD-09: store credit, which RTN issues from this event; or the original method):
   *    Dr sales returns + output GST, Cr store credit liability / gateway clearing. The customer advance was already
   *    consumed by the invoice, so it is not touched. [ASM] The shipping charge is not refunded on RTO (OMS refunds the
   *    goods), so the credit note carries only the goods.
   */
  async fromRto(e: OutboxEvent): Promise<MappedPosting> {
    const p = e.payload as {
      fulfilmentId: string;
      fulfilmentNo?: string;
      orderNo?: string;
      customerId?: string | null;
      locationId: string;
      receiptId?: string;
      businessDate?: string;
      refund?: { method?: string | null; amount?: string | null };
      lines?: { orderLineId: string; qty: number }[];
    };
    const out: PostingInput[] = [];
    const restocked = p.receiptId
      ? await this.stockValue([{ type: RECEIPT_STOCK_SOURCE, id: p.receiptId }])
      : Decimal.ZERO;
    if (!restocked.isZero()) {
      const loc = await this.org.location(p.locationId);
      out.push({
        legalEntityId: loc.legalEntityId,
        date: p.businessDate ?? istDate(e.occurredAt),
        amounts: { inventory: restocked.toFixed(4), cogs: restocked.toFixed(4) },
        dimensions: { locationId: loc.id, channel: 'online', customerId: p.customerId ?? null },
        sourceType: 'om.fulfilment',
        sourceId: p.fulfilmentId,
        postingKey: `event:${e.id}`,
        narration: `RTO ${p.orderNo ?? ''} / ${p.fulfilmentNo ?? p.fulfilmentId} back on stock`,
      });
    }

    const method = p.refund?.method;
    const refund = D(p.refund?.amount);
    const lines = (p.lines ?? []).filter((l) => l.qty > 0);
    // Without a refund (nothing was paid for these lines) there is no payment to give back against the credit note.
    const inv = method && refund.gt(0) && lines.length ? await this.onlineInvoice(p.fulfilmentId) : null;
    if (inv) {
      const date = p.businessDate ?? istDate(e.occurredAt);
      const { doc, totals } = await this.onlineCreditNote(inv, {
        sourceType: 'om.fulfilment',
        sourceId: p.fulfilmentId,
        sourceEventId: e.id,
        date,
        lines: lines.map((l) => ({
          invoiceLineSourceId: l.orderLineId,
          qty: l.qty,
          sourceLineId: l.orderLineId,
        })),
      });
      out.push({
        legalEntityId: inv.legal_entity_id,
        date: doc.doc_date,
        currency: inv.currency,
        amounts: {
          sales_returns: totals.taxable.toFixed(4),
          ...this.gstAmounts(totals),
          [method === 'store_credit' ? 'store_credit_liability' : 'gateway_clearing']: refund.toFixed(4),
        },
        dimensions: { locationId: inv.location_id, channel: 'online', customerId: p.customerId ?? null },
        sourceType: TAX_DOC_SUBJECT,
        sourceId: doc.id,
        postingKey: `credit_note:${doc.id}`,
        narration: `RTO credit note ${doc.doc_no} (${p.orderNo ?? ''} / invoice ${inv.doc_no}, refund ${method})`,
      });
    }
    return out;
  }

  private async totalsOf(doc: TaxDocRow): Promise<TaxTotals> {
    const t = {
      taxable: D(doc.taxable_value),
      cgst: D(doc.cgst),
      sgst: D(doc.sgst),
      igst: D(doc.igst),
      gross: Decimal.ZERO,
    };
    t.gross = t.taxable.add(t.cgst).add(t.sgst).add(t.igst);
    return t;
  }

  // ---------- inter-GSTIN stock transfers ----------

  /**
   * `inv.transfer.dispatched` between two GSTINs: a stock-transfer tax invoice at transfer value (stock cost, OD-30
   * [ASM]), the rate per HSN slab on the average unit value [ASM], queued for an IRN. Journal: Dr input tax (credit at
   * the receiving GSTIN), Cr output GST.
   */
  async fromTransfer(e: OutboxEvent): Promise<PostingInput | null> {
    const p = e.payload as unknown as TransferPayload;
    if (!p.interGstin) return null;
    const lines = p.lines.filter((l) => (l.qty ?? 0) > 0);
    const totalQty = lines.reduce((s, l) => s + (l.qty ?? 0), 0);
    if (!totalQty || D(p.value).lte(0)) return null;
    const from = await this.org.location(p.fromLocationId);
    const to = await this.org.location(p.toLocationId);
    const gstin = await this.gstinOf(from.taxRegistrationId, `Location ${from.code}`);
    const buyer = await this.gstinOf(to.taxRegistrationId, `Location ${to.code}`);
    const date = istDate(e.occurredAt);
    let doc = await this.bySource('inv.transfer_order', e.aggregateId, 'tax_invoice');
    let totals: TaxTotals;
    if (!doc) {
      const tax = await this.db.query<{
        sku_id: string;
        hsn_code_id: string | null;
        hsn_code: string | null;
      }>(`SELECT sku_id, hsn_code_id, hsn_code FROM rpt.fin_sku_tax WHERE sku_id = ANY($1::uuid[])`, [
        lines.map((l) => l.skuId),
      ]);
      const unit = D(p.value).div(totalQty);
      const docLines: DocLine[] = [];
      let left = money(D(p.value));
      for (const [i, l] of lines.entries()) {
        const t = tax.find((x) => x.sku_id === l.skuId);
        if (!t?.hsn_code_id)
          throw AppError.rule('TAX_RULE_MISSING', 'SKU has no HSN code', { skuId: l.skuId });
        const taxable = i === lines.length - 1 ? left : money(unit.mul(l.qty ?? 0));
        left = left.sub(taxable);
        const rate = await this.taxConfig.rateFor(t.hsn_code_id, unit, date);
        docLines.push({
          sourceLineId: l.lineId,
          skuId: l.skuId,
          hsnCode: t.hsn_code,
          qty: l.qty ?? 0,
          taxable,
          ratePct: rate.ratePct,
          tax: money(taxable.mul(rate.ratePct).div(100)),
        });
      }
      const docNo = await this.numbering.next(TRANSFER_INVOICE, {
        legalEntityId: from.legalEntityId,
        taxRegistrationId: gstin.id,
        date,
      });
      ({ doc, totals } = await this.issue({
        legalEntityId: from.legalEntityId,
        gstin,
        locationId: from.id,
        docKind: 'tax_invoice',
        docNo,
        docDate: date,
        supplyType: 'stock_transfer',
        channel: null,
        buyerName: to.code,
        buyerGstin: buyer.registration_no,
        placeOfSupplyState: buyer.state_code,
        sourceType: 'inv.transfer_order',
        sourceId: e.aggregateId,
        sourceEventId: e.id,
        currency: 'INR',
        einvoiceRequired: (await this.ledger.setting(from.legalEntityId, 'gst.einvoice_enabled')) === 'true',
        lines: docLines,
      }));
      await this.gst.linkEwayBill('inv.transfer_order', e.aggregateId, doc.id);
    } else totals = await this.totalsOf(doc);
    return {
      legalEntityId: from.legalEntityId,
      date: doc.doc_date,
      amounts: {
        input_tax: totals.cgst.add(totals.sgst).add(totals.igst).toFixed(4),
        ...this.gstAmounts(totals),
      },
      dimensions: { locationId: from.id },
      sourceType: TAX_DOC_SUBJECT,
      sourceId: doc.id,
      narration: `Stock transfer invoice ${doc.doc_no} (${p.transferNo})`,
    };
  }

  // =====================================================================================================
  // queries
  // =====================================================================================================

  async list(q: z.infer<typeof S.TaxDocumentListQuery>) {
    const f = await this.access.scopeFilter('fin.tax.view');
    const p: unknown[] = [];
    const where = [scopeSql(f, 'd.legal_entity_id', 'd.location_id', p)];
    if (q.legalEntityId) where.push(`d.legal_entity_id = $${p.push(q.legalEntityId)}`);
    if (q.docKind) where.push(`d.doc_kind = $${p.push(q.docKind)}`);
    if (q.sourceType) where.push(`d.source_type = $${p.push(q.sourceType)}`);
    if (q.sourceId) where.push(`d.source_id = $${p.push(q.sourceId)}`);
    if (q.from) where.push(`d.doc_date >= $${p.push(q.from)}`);
    if (q.to) where.push(`d.doc_date <= $${p.push(q.to)}`);
    p.push(q.limit);
    return this.db
      .query(
        `SELECT d.id, d.legal_entity_id, d.location_id, g.registration_no AS gstin, d.doc_kind, d.doc_no, d.doc_date,
                d.supply_type, d.channel, d.source_type, d.source_id, d.taxable_value, d.cgst, d.sgst, d.igst, d.total,
                d.status, d.retain_until
         FROM tax.tax_document d JOIN org.tax_registration g ON g.id = d.tax_registration_id
         WHERE ${where.join(' AND ')} ORDER BY d.doc_date DESC, d.doc_no DESC LIMIT $${p.length}`,
        p,
      )
      .then(toApiAll);
  }

  async get(id: string) {
    const d = await this.db.one<TaxDocRow & { location_id: string | null; tax_registration_id: string }>(
      `SELECT d.*, g.registration_no AS gstin FROM tax.tax_document d JOIN org.tax_registration g ON g.id = d.tax_registration_id
       WHERE d.id = $1`,
      [id],
    );
    if (!d) throw AppError.notFound('Tax document', id);
    await this.access.assert('fin.tax.view', { legalEntityId: d.legal_entity_id, locationId: d.location_id });
    const lines = await this.db.query(
      `SELECT * FROM tax.tax_document_line WHERE tax_document_id = $1 ORDER BY line_no`,
      [id],
    );
    const journals = await this.db.query(
      `SELECT id, journal_no, journal_date, status, kind FROM fin.journal_entry WHERE source_type = $1 AND source_id = $2
       ORDER BY created_at`,
      [TAX_DOC_SUBJECT, id],
    );
    const einvoice = await this.db.one(`SELECT * FROM tax.einvoice_record WHERE tax_document_id = $1`, [id]);
    return {
      ...toApi(d),
      lines: toApiAll(lines),
      journals: toApiAll(journals),
      einvoice: einvoice ? toApi(einvoice) : null,
    };
  }
}
