import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import type * as S from './fin.schemas.js';
import { LedgerService } from './ledger.service.js';
import { PostingService } from './posting.service.js';

export type IcInvoiceInput = z.infer<typeof S.IcInvoiceIn>;
export type LandedCostInput = z.infer<typeof S.LandedCostIn>;

/**
 * Intercompany invoicing SG -> IN (spec §4.16 Intercompany, DQ 1.2, 1.3, 1.5; AC-19 groundwork). LGX calls
 * `createInvoice` at customs clearance with the shipment's goods at cost; the transfer price is cost plus a configurable
 * markup [ASM OD-07]. One invoice per shipment (idempotent). It posts mirrored entries: SG Dr intercompany receivable /
 * Cr intercompany revenue, and IN Dr inventory / Cr intercompany payable, each in its own functional currency.
 */
@Injectable()
export class IntercompanyService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(PostingService) private readonly posting: PostingService,
  ) {}

  async createInvoice(v: z.infer<typeof S.IcInvoiceIn>) {
    await this.access.assert('fin.ic.create', { legalEntityId: v.sellerEntityId });
    if (v.sellerEntityId === v.buyerEntityId)
      throw AppError.rule('FIN_IC_SAME_ENTITY', 'Seller and buyer must be different legal entities');
    const existing = await this.db.one<{ id: string }>(
      `SELECT id FROM fin.intercompany_invoice WHERE shipment_id = $1`,
      [v.shipmentId],
    );
    if (existing) return this.get(existing.id, false);
    const seller = await this.org.legalEntity(v.sellerEntityId);
    const buyer = await this.org.legalEntity(v.buyerEntityId);
    const currency = v.currency ?? seller.functionalCurrency;
    const markup = Decimal.of(v.markupPct ?? (await this.ledger.setting(seller.id, 'ic.markup_pct')));
    const factor = Decimal.of(1).add(markup.div(100));
    const lines = v.lines.map((l) => {
      const unitPrice = Decimal.of(l.unitCost).mul(factor).round(4);
      return { ...l, unitPrice, amount: Decimal.of(l.qty).mul(unitPrice).round(4) };
    });
    const total = Decimal.sum(lines.map((l) => l.amount));
    if (!total.gt(0))
      throw AppError.rule('FIN_IC_ZERO', 'Intercompany invoice total must be greater than zero');
    const sellerRate = await this.org.fxRate(currency, seller.functionalCurrency, v.invoiceDate);
    const buyerRate = await this.org.fxRate(currency, buyer.functionalCurrency, v.invoiceDate);
    return this.db.tx(async () => {
      const no = await this.numbering.next('IC_INVOICE', { legalEntityId: seller.id, date: v.invoiceDate });
      const inv = await insertRow(this.db, 'fin.intercompany_invoice', {
        icInvoiceNo: no,
        sellerEntityId: seller.id,
        buyerEntityId: buyer.id,
        shipmentId: v.shipmentId,
        invoiceDate: v.invoiceDate,
        currency,
        transferPriceMethod: 'cost_plus',
        markupPct: markup.toFixed(4),
        total: total.toFixed(4),
        sellerFxRate: sellerRate.toFixed(8),
        buyerFxRate: buyerRate.toFixed(8),
      });
      const id = inv.id as string;
      let n = 0;
      for (const l of lines)
        await insertRow(this.db, 'fin.intercompany_invoice_line', {
          icInvoiceId: id,
          lineNo: ++n,
          skuId: l.skuId,
          qty: l.qty,
          unitCost: l.unitCost,
          unitPrice: l.unitPrice.toFixed(4),
          amount: l.amount.toFixed(4),
        });
      const common = {
        date: v.invoiceDate,
        currency,
        sourceType: 'fin.intercompany_invoice',
        sourceId: id,
        narration: `Intercompany invoice ${no} (shipment ${v.shipmentId})`,
      };
      const sj = await this.posting.post('fin.ic_invoice.seller', {
        ...common,
        legalEntityId: seller.id,
        fxRate: sellerRate,
        amounts: { ic_receivable: total, ic_revenue: total },
        postingKey: `ic:${id}:seller`,
      });
      const bj = await this.posting.post('fin.ic_invoice.buyer', {
        ...common,
        legalEntityId: buyer.id,
        fxRate: buyerRate,
        amounts: { inventory: total, ic_payable: total },
        postingKey: `ic:${id}:buyer`,
      });
      await updateRow(this.db, 'fin.intercompany_invoice', id, {
        sellerJournalId: sj.id,
        buyerJournalId: bj.id,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'fin.intercompany_invoice',
        subjectId: id,
        after: {
          icInvoiceNo: no,
          shipmentId: v.shipmentId,
          total: total.toFixed(4),
          currency,
          markup: markup.toFixed(4),
        },
      });
      await this.outbox.publish('fin.intercompany_invoice.created', 'fin.intercompany_invoice', id, {
        icInvoiceNo: no,
        shipmentId: v.shipmentId,
        sellerEntityId: seller.id,
        buyerEntityId: buyer.id,
        currency,
        total: total.toFixed(4),
      });
      return this.get(id, false);
    });
  }

  async get(id: string, check = true) {
    const inv = await getRow<{ seller_entity_id: string; buyer_entity_id: string }>(
      this.db,
      'fin.intercompany_invoice',
      id,
      'Intercompany invoice',
    );
    if (check && !(await this.access.can('fin.ic.view', { legalEntityId: inv.buyer_entity_id })))
      await this.access.assert('fin.ic.view', { legalEntityId: inv.seller_entity_id });
    const lines = await this.db.query(
      `SELECT * FROM fin.intercompany_invoice_line WHERE ic_invoice_id = $1 ORDER BY line_no`,
      [id],
    );
    return { ...toApi(inv), lines: toApiAll(lines) };
  }

  async list(legalEntityId?: string) {
    const params: unknown[] = [legalEntityId ?? null];
    const f = await this.access.scopeFilter('fin.ic.view');
    const a = scopeSql(f, 'seller_entity_id', null, params);
    const b = scopeSql(f, 'buyer_entity_id', null, params);
    return this.db
      .query(
        `SELECT * FROM fin.intercompany_invoice WHERE ($1::uuid IS NULL OR seller_entity_id = $1 OR buyer_entity_id = $1)
           AND (${a} OR ${b}) ORDER BY invoice_date DESC, ic_invoice_no DESC LIMIT 500`,
        params,
      )
      .then(toApiAll);
  }

  // ---------- landed cost ----------
  /**
   * Landed-cost and duty posting for LGX (AC-20 groundwork). LGX allocates; FIN capitalises the charges into inventory:
   * Dr inventory, Cr freight/clearing accrual and customs duty payable. An `accrual` is posted at clearance and reversed
   * when the `final` posting arrives. Idempotent per shipment and kind.
   * A late charge after finalisation (spec §4.7 (c)) posts an `adjustment` (event `fin.landed_cost_adjustment`):
   * Dr inventory for the part revalued on stock and Dr COGS for the part on goods already sold, Cr freight/clearing
   * accrual and customs duty payable. Idempotent per LGX posting.
   */
  async postLandedCost(v: z.infer<typeof S.LandedCostIn>) {
    await this.access.assert('fin.landed_cost.post', { legalEntityId: v.legalEntityId });
    const le = await this.org.legalEntity(v.legalEntityId);
    const adjustment = v.kind === 'adjustment';
    if (adjustment && !v.sourcePostingId)
      throw AppError.badRequest(
        'FIN_SOURCE_POSTING_REQUIRED',
        'sourcePostingId is required for a landed-cost adjustment',
      );
    return this.db.tx(async () => {
      const dup = await this.db.one(
        `SELECT * FROM fin.landed_cost_posting WHERE shipment_id = $1 AND kind = $2
           AND ($3::uuid IS NULL OR source_posting_id = $3)`,
        [v.shipmentId, v.kind, adjustment ? v.sourcePostingId : null],
      );
      if (dup) return toApi(dup);
      const freight = Decimal.of(v.freightAmount);
      const duty = Decimal.of(v.dutyAmount);
      const other = Decimal.of(v.otherAmount);
      const total = freight.add(duty).add(other);
      if (!total.gt(0)) throw AppError.rule('FIN_LANDED_COST_ZERO', 'Landed cost must be greater than zero');
      const cogs = adjustment ? Decimal.min(Decimal.of(v.cogsAmount ?? '0'), total) : Decimal.ZERO;
      if (v.kind === 'final') {
        const accrual = await this.db.one<{ id: string; journal_id: string; legal_entity_id: string }>(
          `SELECT id, journal_id, legal_entity_id FROM fin.landed_cost_posting WHERE shipment_id = $1 AND kind = 'accrual' AND status = 'posted'`,
          [v.shipmentId],
        );
        if (accrual) {
          await this.ledger.reverseInternal(accrual.journal_id, v.postingDate, 'Landed cost finalised');
          await updateRow(this.db, 'fin.landed_cost_posting', accrual.id, { status: 'superseded' });
        }
      }
      const j = await this.posting.post(adjustment ? 'fin.landed_cost_adjustment' : 'fin.landed_cost', {
        legalEntityId: le.id,
        date: v.postingDate,
        currency: v.currency ?? le.functionalCurrency,
        amounts: {
          inventory: total.sub(cogs),
          ...(adjustment ? { cogs } : {}),
          landed_cost_accrual: freight.add(other),
          duty_payable: duty,
        },
        dimensions: { locationId: v.locationId ?? null },
        sourceType: 'lgx.shipment',
        sourceId: v.shipmentId,
        postingKey: `landed_cost:${v.shipmentId}:${v.kind}${adjustment ? `:${v.sourcePostingId}` : ''}`,
        narration: `Landed cost ${v.kind} for shipment ${v.shipmentId}`,
      });
      const row = await insertRow(this.db, 'fin.landed_cost_posting', {
        legalEntityId: le.id,
        shipmentId: v.shipmentId,
        kind: v.kind,
        postingDate: v.postingDate,
        currency: v.currency ?? le.functionalCurrency,
        freightAmount: freight.toFixed(4),
        dutyAmount: duty.toFixed(4),
        otherAmount: other.toFixed(4),
        cogsAmount: cogs.toFixed(4),
        sourcePostingId: adjustment ? v.sourcePostingId : null,
        journalId: j.id,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'fin.landed_cost_posting',
        subjectId: row.id as string,
        after: { shipmentId: v.shipmentId, kind: v.kind, total: total.toFixed(4), journalNo: j.journalNo },
      });
      return toApi(row);
    });
  }
}
