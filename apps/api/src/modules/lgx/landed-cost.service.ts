import { Inject, Injectable } from '@nestjs/common';
import { Decimal, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { StockService } from '../inv/index.js';
import { DiscrepancyService } from './discrepancy.service.js';
import type * as S from './lgx.schemas.js';
import {
  type AllocationBasis,
  AllocationError,
  allocateCharge,
  type AllocLine,
  type ChargeType,
  defaultBasis,
  defaultPayer,
  defaultRecoverable,
  EXPECTED_CHARGES,
  finaliseBlockers,
  todayIst,
} from './lgx.rules.js';
import {
  lockShipment,
  SHIPMENT,
  shipmentLines,
  type ShipmentLineRow,
  type ShipmentRow,
  transition,
} from './shipment-state.js';

interface ChargeRow {
  id: string;
  shipment_id: string;
  charge_type: ChargeType;
  amount: string;
  currency: string;
  charge_date: string;
  amount_inr: string | null;
  payer_legal_entity_id: string;
  supplier_id: string | null;
  supplier_invoice_id: string | null;
  allocation_basis: AllocationBasis;
  is_recoverable_tax: boolean;
  status: 'estimated' | 'actual' | 'waived';
  source: 'manual' | 'customs_entry';
  is_adjustment: boolean;
  posted_at: Date | null;
}

/** Events published when landed cost is posted: the spec catalogue name (§8.4) and the M3 integration name. */
export const LANDED_COST_EVENTS = ['lgx.landed_cost.finalised', 'lgx.landed_cost.posted'] as const;

const FINAL: ShipmentRow['status'][] = ['costed', 'closed'];

/**
 * Cost charges and landed cost (spec §4.7 "Landed cost", §6.4, AC-20). Charges: freight (payer SG), insurance,
 * clearance, duty (payer IN, from the bill of entry), other. Allocation: freight by weight, duty by value, others by a
 * configurable basis (default value), each with the largest-remainder method so Σ allocations = charge exactly.
 * Recoverable taxes (import IGST, [ASM OD-31]) stay out of cost. Finalisation revalues item cost in INV and publishes
 * the posting for FIN; a charge entered after finalisation posts an adjustment allocation.
 */
@Injectable()
export class LandedCostService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(DiscrepancyService) private readonly discrepancies: DiscrepancyService,
  ) {}

  private charges(shipmentId: string, forUpdate = false) {
    return this.db.query<ChargeRow>(
      `SELECT * FROM lgx.cost_charge WHERE shipment_id = $1 ORDER BY created_at, charge_type, id${forUpdate ? ' FOR UPDATE' : ''}`,
      [shipmentId],
    );
  }

  // ======================================================================================
  // view and preview (UI-23: charges, allocation by line, per-SKU unit cost before and after)
  // ======================================================================================
  async view(shipmentId: string) {
    const s = await this.db.one<ShipmentRow>(`SELECT * FROM lgx.shipment WHERE id = $1`, [shipmentId]);
    if (!s) throw AppError.notFound('Shipment', shipmentId);
    await this.access.assert('lgx.shipment.view', { legalEntityId: s.importer_legal_entity_id });
    const charges = await this.charges(shipmentId);
    const posted = await this.db.query(
      `SELECT a.*, c.charge_type, l.sku_id, l.line_no FROM lgx.landed_cost_allocation a
       JOIN lgx.cost_charge c ON c.id = a.cost_charge_id JOIN lgx.shipment_line l ON l.id = a.shipment_line_id
       WHERE c.shipment_id = $1 ORDER BY c.created_at, l.line_no`,
      [shipmentId],
    );
    let preview: unknown = null;
    let previewError: { code: string; message: string } | null = null;
    if (!FINAL.includes(s.status) && s.status !== 'cancelled') {
      try {
        preview = await this.compute(
          s,
          charges.filter((c) => this.allocatable(c, true)),
        );
      } catch (e) {
        if (e instanceof AppError) previewError = { code: e.code, message: e.message };
        else throw e;
      }
    }
    return {
      shipmentId,
      shipmentNo: s.shipment_no,
      status: s.status,
      charges: toApiAll(charges as unknown as Record<string, unknown>[]),
      expectedChargeTypes: EXPECTED_CHARGES,
      blockers: finaliseBlockers(charges),
      allocations: toApiAll(posted),
      preview,
      previewError,
    };
  }

  /** Allocated in landed cost: not waived, not recoverable tax, amount > 0 (estimated ones only in a preview). */
  private allocatable(c: ChargeRow, includeEstimated: boolean) {
    if (c.status === 'waived' || c.is_recoverable_tax || !Decimal.of(c.amount).gt(0)) return false;
    return includeEstimated || c.status === 'actual';
  }

  /**
   * Value basis per line in the importer's currency: the transfer value set at clearance, else (preview before
   * clearance) the FOB value at the reference rate.
   */
  private async allocLines(lines: ShipmentLineRow[], currency: string): Promise<AllocLine[]> {
    const out: AllocLine[] = [];
    for (const l of lines) {
      const value =
        l.importer_value !== null
          ? Decimal.of(l.importer_value)
          : Decimal.of(l.fob_value).mul(await this.org.fxRate(l.fob_currency, currency, todayIst()));
      out.push({
        id: l.id,
        qty: Decimal.of(l.qty_shipped),
        weightKg: l.gross_weight_kg === null ? null : Decimal.of(l.gross_weight_kg),
        value,
      });
    }
    return out;
  }

  /** Allocation of charges over the shipment's lines, in the importer's functional currency (2 dp, exact sums). */
  private async compute(s: ShipmentRow, charges: ChargeRow[]) {
    const importer = await this.org.legalEntity(s.importer_legal_entity_id);
    const currency = importer.functionalCurrency;
    const lines = await shipmentLines(this.db, s.id);
    const alloc = await this.allocLines(lines, currency);
    const result: {
      charge: ChargeRow;
      fxRate: Decimal;
      amountInr: Decimal;
      parts: { lineId: string; basisValue: Decimal; amount: Decimal }[];
    }[] = [];
    for (const c of charges) {
      const fxRate = await this.org.fxRate(c.currency, currency, c.charge_date);
      const amountInr = Decimal.of(c.amount).mul(fxRate).round(2);
      try {
        result.push({
          charge: c,
          fxRate,
          amountInr,
          parts: allocateCharge(amountInr, alloc, c.allocation_basis),
        });
      } catch (e) {
        if (e instanceof AllocationError)
          throw AppError.rule(e.code, `${c.charge_type}: ${e.message}`, { chargeId: c.id });
        throw e;
      }
    }
    // Per line and per SKU totals.
    const perLine = new Map<string, Decimal>();
    for (const r of result)
      for (const p of r.parts) perLine.set(p.lineId, (perLine.get(p.lineId) ?? Decimal.ZERO).add(p.amount));
    const perSku = new Map<string, { qty: number; qtyAffected: number; amount: Decimal }>();
    for (const l of lines) {
      const t = perSku.get(l.sku_id) ?? { qty: 0, qtyAffected: 0, amount: Decimal.ZERO };
      t.qty += l.qty_shipped;
      // Units actually received carry the cost; before receipt (or nothing received) the shipped quantity does.
      t.qtyAffected += l.qty_received > 0 ? l.qty_received : l.qty_shipped;
      t.amount = t.amount.add(perLine.get(l.id) ?? Decimal.ZERO);
      perSku.set(l.sku_id, t);
    }
    return {
      currency,
      total: Decimal.sum(result.map((r) => r.amountInr)).toFixed(2),
      charges: result.map((r) => ({
        chargeId: r.charge.id,
        chargeType: r.charge.charge_type,
        basis: r.charge.allocation_basis,
        amount: r.charge.amount,
        currency: r.charge.currency,
        fxRate: r.fxRate.toFixed(8),
        amountInr: r.amountInr.toFixed(2),
        allocations: r.parts.map((p) => ({
          shipmentLineId: p.lineId,
          basisValue: p.basisValue.toFixed(4),
          amountInr: p.amount.toFixed(2),
        })),
      })),
      lines: lines.map((l) => {
        const amt = perLine.get(l.id) ?? Decimal.ZERO;
        const before = l.importer_unit_cost === null ? null : Decimal.of(l.importer_unit_cost);
        return {
          shipmentLineId: l.id,
          skuId: l.sku_id,
          qtyShipped: l.qty_shipped,
          landedCost: amt.toFixed(2),
          unitCostBefore: before?.toFixed(4) ?? null,
          unitCostAfter: before ? before.add(amt.div(l.qty_shipped)).round(4).toFixed(4) : null,
        };
      }),
      skus: [...perSku].map(([skuId, t]) => ({
        skuId,
        qty: t.qty,
        qtyAffected: t.qtyAffected,
        amount: t.amount.toFixed(2),
      })),
      raw: result,
    };
  }

  // ======================================================================================
  // charges
  // ======================================================================================
  async addCharge(shipmentId: string, v: S.ChargeIn) {
    return this.db.tx(async () => {
      const s = await lockShipment(this.db, shipmentId);
      await this.access.assert('lgx.charge.manage', { legalEntityId: s.importer_legal_entity_id });
      if (s.status === 'cancelled') throw AppError.rule('LGX_SHIPMENT_LOCKED', 'The shipment is cancelled');
      if (v.status === 'waived') {
        await this.access.assert('lgx.charge.waive', { legalEntityId: s.importer_legal_entity_id });
        if (!v.waiveNote) throw AppError.badRequest('LGX_WAIVE_NOTE', 'A waived charge needs a note');
      }
      const late = FINAL.includes(s.status);
      if (late && v.status !== 'actual')
        throw AppError.rule(
          'LGX_LANDED_COST_FINALISED',
          'Landed cost is finalised: only an actual charge can be added (as an adjustment)',
        );
      const payer =
        v.payerLegalEntityId ??
        defaultPayer(v.chargeType, {
          buyer: s.buyer_legal_entity_id,
          importer: s.importer_legal_entity_id,
        });
      if (payer !== s.buyer_legal_entity_id && payer !== s.importer_legal_entity_id)
        throw AppError.rule('LGX_PAYER', 'The payer must be the shipment buyer (SG) or importer (IN)');
      await this.org.fxRate(
        v.currency,
        (await this.org.legalEntity(s.importer_legal_entity_id)).functionalCurrency,
        v.chargeDate ?? todayIst(),
      );
      const row = await insertRow<ChargeRow>(this.db, 'lgx.cost_charge', {
        shipmentId,
        chargeType: v.chargeType,
        amount: v.amount,
        currency: v.currency,
        chargeDate: v.chargeDate ?? todayIst(),
        payerLegalEntityId: payer,
        supplierId: v.supplierId,
        supplierInvoiceId: v.supplierInvoiceId,
        allocationBasis: v.allocationBasis ?? defaultBasis(v.chargeType),
        isRecoverableTax: v.isRecoverableTax ?? defaultRecoverable(v.chargeType),
        status: v.status,
        waiveNote: v.status === 'waived' ? v.waiveNote : null,
        isAdjustment: late,
        note: v.note,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'lgx.cost_charge',
        subjectId: row.id,
        after: row,
      });
      // §4.7 (c): a late charge after finalisation posts an adjustment allocation straight away.
      if (late && this.allocatable(row, false)) await this.post(s, [row], true);
      return this.view(shipmentId);
    });
  }

  async updateCharge(chargeId: string, v: z.infer<typeof S.ChargePatch>) {
    return this.db.tx(async () => {
      const c = await lockRow<ChargeRow>(this.db, 'lgx.cost_charge', chargeId, 'Charge');
      const s = await lockShipment(this.db, c.shipment_id);
      await this.access.assert('lgx.charge.manage', { legalEntityId: s.importer_legal_entity_id });
      this.assertEditable(c, s);
      if (c.source === 'customs_entry')
        throw AppError.rule(
          'LGX_CHARGE_FROM_CUSTOMS',
          'Duty charges follow the customs entry; correct it there',
        );
      if (
        v.payerLegalEntityId &&
        ![s.buyer_legal_entity_id, s.importer_legal_entity_id].includes(v.payerLegalEntityId)
      )
        throw AppError.rule('LGX_PAYER', 'The payer must be the shipment buyer (SG) or importer (IN)');
      const row = await updateRow<ChargeRow>(this.db, 'lgx.cost_charge', chargeId, v);
      await this.audit.record({
        action: 'update',
        subjectType: 'lgx.cost_charge',
        subjectId: chargeId,
        before: c,
        after: row,
      });
      return this.view(c.shipment_id);
    });
  }

  /** Finance waives an expected charge (§6.4 "unless a Finance user waives them"). */
  async waiveCharge(chargeId: string, note: string) {
    return this.db.tx(async () => {
      const c = await lockRow<ChargeRow>(this.db, 'lgx.cost_charge', chargeId, 'Charge');
      const s = await lockShipment(this.db, c.shipment_id);
      await this.access.assert('lgx.charge.waive', { legalEntityId: s.importer_legal_entity_id });
      this.assertEditable(c, s);
      const row = await updateRow<ChargeRow>(this.db, 'lgx.cost_charge', chargeId, {
        status: 'waived',
        waiveNote: note,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'lgx.cost_charge',
        subjectId: chargeId,
        before: { status: c.status },
        after: { status: 'waived', note },
      });
      return this.view(row.shipment_id);
    });
  }

  private assertEditable(c: ChargeRow, s: ShipmentRow) {
    if (c.posted_at || FINAL.includes(s.status))
      throw AppError.rule('LGX_CHARGE_POSTED', 'The charge is posted; enter a new charge as an adjustment');
  }

  // ======================================================================================
  // finalise
  // ======================================================================================
  /**
   * Finalise landed cost (AC-20): all expected charges entered (actual) or waived, none estimated; allocate, store the
   * allocations, revalue item cost in INV and publish the posting for FIN. received -> costed (-> closed when no
   * discrepancy is open).
   */
  async finalise(shipmentId: string) {
    return this.db.tx(async () => {
      const s = await lockShipment(this.db, shipmentId);
      await this.access.assert('lgx.landed_cost.finalise', { legalEntityId: s.importer_legal_entity_id });
      if (s.status !== 'received')
        throw AppError.conflict(
          'INVALID_STATE_TRANSITION',
          `Shipment: landed cost is finalised after receipt (this one is ${s.status})`,
          { current: s.status, action: 'finalise' },
        );
      const charges = await this.charges(shipmentId, true);
      const b = finaliseBlockers(charges);
      if (b.estimated || b.missing.length)
        throw AppError.rule(
          'LGX_CHARGES_INCOMPLETE',
          'Enter every expected charge as actual, or have Finance waive it, before finalising',
          b,
        );
      const posting = await this.post(
        s,
        charges.filter((c) => this.allocatable(c, false)),
        false,
      );
      const row = await transition(this.db, this.audit, s, 'finalise', { costedAt: new Date() });
      await this.discrepancies.closeIfResolved(s.id);
      return { shipment: toApi(row), posting };
    });
  }

  /** Allocate and post charges: allocation rows, INV revaluation per SKU, and the FIN events. */
  private async post(s: ShipmentRow, charges: ChargeRow[], adjustment: boolean) {
    const postingId = uuidv7();
    const r = charges.length ? await this.compute(s, charges) : null;
    const now = new Date();
    for (const x of r?.raw ?? []) {
      for (const p of x.parts)
        await insertRow(this.db, 'lgx.landed_cost_allocation', {
          costChargeId: x.charge.id,
          shipmentLineId: p.lineId,
          basis: x.charge.allocation_basis,
          basisValue: p.basisValue.toFixed(4),
          allocatedAmountInr: p.amount.toFixed(4),
          postingId,
        });
      await updateRow(this.db, 'lgx.cost_charge', x.charge.id, {
        fxRate: x.fxRate.toFixed(8),
        amountInr: x.amountInr.toFixed(4),
        postedAt: now,
        postingId,
      });
    }
    const revaluations = [];
    for (const k of r?.skus ?? []) {
      if (!Decimal.of(k.amount).gt(0)) continue;
      const rv = (await this.stock.applyLandedCost({
        skuId: k.skuId,
        legalEntityId: s.importer_legal_entity_id,
        amount: k.amount,
        qtyAffected: k.qtyAffected,
        sourceType: SHIPMENT,
        sourceId: s.id,
      })) as Record<string, string>;
      revaluations.push({
        skuId: k.skuId,
        qty: k.qty,
        qtyAffected: k.qtyAffected,
        amount: k.amount,
        amountToStock: rv.amountToStock,
        amountToCogs: rv.amountToCogs,
        avgCostBefore: rv.avgCostBefore,
        avgCostAfter: rv.avgCostAfter,
      });
    }
    // Recoverable taxes are reported for FIN (input credit) but are not cost.
    const all = await this.charges(s.id);
    const recoverable = adjustment ? [] : all.filter((c) => c.is_recoverable_tax && c.status === 'actual');
    const byType = (types: string[]) =>
      Decimal.sum((r?.raw ?? []).filter((x) => types.includes(x.charge.charge_type)).map((x) => x.amountInr));
    const payload = {
      postingId,
      shipmentId: s.id,
      shipmentNo: s.shipment_no,
      legalEntityId: s.importer_legal_entity_id,
      buyerLegalEntityId: s.buyer_legal_entity_id,
      locationId: s.destination_location_id,
      postingDate: todayIst(),
      adjustment,
      currency: r?.currency ?? (await this.org.legalEntity(s.importer_legal_entity_id)).functionalCurrency,
      total: r?.total ?? '0.00',
      freightAmount: byType(['freight']).toFixed(2),
      dutyAmount: byType(['duty_bcd', 'duty_sws', 'import_igst']).toFixed(2),
      otherAmount: byType(['insurance', 'clearance', 'other']).toFixed(2),
      charges: (r?.raw ?? []).map((x) => ({
        chargeId: x.charge.id,
        chargeType: x.charge.charge_type,
        payerLegalEntityId: x.charge.payer_legal_entity_id,
        supplierId: x.charge.supplier_id,
        supplierInvoiceId: x.charge.supplier_invoice_id,
        amount: x.charge.amount,
        currency: x.charge.currency,
        fxRate: x.fxRate.toFixed(8),
        amountFunctional: x.amountInr.toFixed(2),
        basis: x.charge.allocation_basis,
      })),
      allocations: (r?.raw ?? []).flatMap((x) =>
        x.parts.map((p) => ({
          chargeId: x.charge.id,
          shipmentLineId: p.lineId,
          amount: p.amount.toFixed(2),
        })),
      ),
      skus: revaluations,
      recoverableTaxes: recoverable.map((c) => ({
        chargeId: c.id,
        chargeType: c.charge_type,
        amount: c.amount,
        currency: c.currency,
      })),
    };
    await this.audit.record({
      action: 'state_change',
      subjectType: SHIPMENT,
      subjectId: s.id,
      after: { landedCost: adjustment ? 'adjustment' : 'finalised', postingId, total: payload.total },
    });
    for (const type of LANDED_COST_EVENTS) await this.outbox.publish(type, SHIPMENT, s.id, payload);
    return payload;
  }
}
