import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { LedgerService } from '../fin/index.js';
import { type MovementInput, StockService } from '../inv/index.js';
import type * as S from './lgx.schemas.js';
import { costPlus, missingDocuments, todayIst } from './lgx.rules.js';
import { CUSTOMS_BROKER_PORT, type CustomsBrokerPort } from './ports.js';
import { lockShipment, SHIPMENT, shipmentLines, transition } from './shipment-state.js';

interface CustomsRow {
  id: string;
  shipment_id: string;
  bill_of_entry_no: string;
  be_date: string;
  port_code: string;
  assessable_value_inr: string;
  bcd_amount: string;
  sws_amount: string;
  igst_amount: string;
  other_duty_amount: string;
  igst_recoverable: boolean;
  duty_paid_on: string | null;
  cleared_at: Date | null;
}

/** Events published at clearance: the spec catalogue name (§8.4) and the M3 integration name, same payload. */
export const CLEARED_EVENTS = ['lgx.customs.cleared', 'lgx.shipment.cleared'] as const;

/**
 * Customs entry and clearance (spec §4.7 "Customs", §6.4 W4, AC-18, AC-19). The bill of entry carries the duty
 * components, which become the shipment's duty charges (payer IN). Clearance needs the seven documents and the bill of
 * entry; it transfers ownership SG -> IN in INV (ownership_transfer_out / _in, same transaction) at the intercompany
 * transfer price and publishes the clearance for FIN's intercompany invoice.
 */
@Injectable()
export class CustomsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(CUSTOMS_BROKER_PORT) private readonly broker: CustomsBrokerPort,
  ) {}

  async get(shipmentId: string) {
    const s = await lockShipmentRead(this.db, shipmentId);
    await this.access.assert('lgx.shipment.view', { legalEntityId: s.importer_legal_entity_id });
    const c = await this.db.one(`SELECT * FROM lgx.customs_entry WHERE shipment_id = $1`, [shipmentId]);
    if (!c) throw AppError.notFound('Customs entry for shipment', shipmentId);
    return toApi(c);
  }

  /** Enter or correct the customs entry before clearance; duty charges follow it (payer IN, by value). */
  async upsert(shipmentId: string, v: S.CustomsEntryIn) {
    return this.db.tx(async () => {
      const s = await lockShipment(this.db, shipmentId);
      await this.access.assert('lgx.customs.manage', { legalEntityId: s.importer_legal_entity_id });
      if (!['departed', 'arrived'].includes(s.status))
        throw AppError.rule(
          'LGX_CUSTOMS_STATUS',
          `The customs entry is entered for a departed or arrived shipment (this one is ${s.status})`,
        );
      const dupBoe = await this.db.one(
        `SELECT 1 FROM lgx.customs_entry WHERE bill_of_entry_no = $1 AND shipment_id <> $2`,
        [v.billOfEntryNo, shipmentId],
      );
      if (dupBoe)
        throw AppError.conflict(
          'LGX_BOE_EXISTS',
          `Bill of entry ${v.billOfEntryNo} belongs to another shipment`,
        );
      const filed = await this.broker.fileBillOfEntry({
        shipmentNo: s.shipment_no,
        billOfEntryNo: v.billOfEntryNo,
        beDate: v.beDate,
        portCode: v.portCode,
        customsBrokerSupplierId: s.customs_broker_supplier_id,
      });
      const existing = await this.db.one<CustomsRow>(
        `SELECT * FROM lgx.customs_entry WHERE shipment_id = $1 FOR UPDATE`,
        [shipmentId],
      );
      const values = { ...v, brokerRef: filed.brokerRef };
      const row = existing
        ? await updateRow<CustomsRow>(this.db, 'lgx.customs_entry', existing.id, values)
        : await insertRow<CustomsRow>(this.db, 'lgx.customs_entry', { shipmentId, ...values });
      await this.audit.record({
        action: existing ? 'update' : 'create',
        subjectType: 'lgx.customs_entry',
        subjectId: row.id,
        before: existing ?? undefined,
        after: row,
      });
      await this.syncDutyCharges(s, row);
      return toApi(row);
    });
  }

  /** Duty components of the bill of entry as charges (replaced while nothing is posted). */
  private async syncDutyCharges(s: { id: string; importer_legal_entity_id: string }, c: CustomsRow) {
    await this.db.query(
      `DELETE FROM lgx.cost_charge WHERE shipment_id = $1 AND source = 'customs_entry' AND posted_at IS NULL`,
      [s.id],
    );
    const currency = (await this.org.legalEntity(s.importer_legal_entity_id)).functionalCurrency;
    const parts: [string, string, boolean][] = [
      ['duty_bcd', c.bcd_amount, false],
      ['duty_sws', c.sws_amount, false],
      // [ASM OD-31] import IGST is recoverable (input credit) and stays out of landed cost unless flagged otherwise.
      ['import_igst', c.igst_amount, c.igst_recoverable],
      ['other', c.other_duty_amount, false],
    ];
    for (const [chargeType, amount, recoverable] of parts) {
      if (!Decimal.of(amount).gt(0)) continue;
      await insertRow(this.db, 'lgx.cost_charge', {
        shipmentId: s.id,
        chargeType,
        amount,
        currency,
        chargeDate: c.be_date,
        payerLegalEntityId: s.importer_legal_entity_id,
        allocationBasis: 'value',
        isRecoverableTax: recoverable,
        status: 'actual',
        source: 'customs_entry',
        note: `Bill of entry ${c.bill_of_entry_no}`,
      });
    }
  }

  /**
   * Mark the shipment customs-cleared (AC-18, AC-19). Requires the seven documents and the bill of entry. In one
   * transaction: INV ownership_transfer_out (SG, − in_transit) and ownership_transfer_in (IN, + in_transit at the
   * transfer price in INR), the lines' intercompany prices, and the clearance events for FIN.
   */
  async clear(shipmentId: string, v: { clearedOn?: string }) {
    return this.db.tx(async () => {
      const s = await lockShipment(this.db, shipmentId);
      await this.access.assert('lgx.customs.clear', { legalEntityId: s.importer_legal_entity_id });
      if (s.status !== 'arrived')
        throw AppError.conflict(
          'INVALID_STATE_TRANSITION',
          `Shipment: cannot clear customs from ${s.status}`,
          {
            current: s.status,
            action: 'clear',
          },
        );
      const docs = await this.db.query<{ doc_type: string }>(
        `SELECT DISTINCT d.doc_type FROM lgx.shipment_document d JOIN doc.file_object f ON f.id = d.file_id
         WHERE d.shipment_id = $1 AND f.status = 'stored'`,
        [shipmentId],
      );
      const missing = missingDocuments(docs.map((d) => d.doc_type));
      const c = await this.db.one<CustomsRow>(
        `SELECT * FROM lgx.customs_entry WHERE shipment_id = $1 FOR UPDATE`,
        [shipmentId],
      );
      if (missing.length || !c)
        throw AppError.rule(
          missing.length ? 'LGX_DOCUMENTS_MISSING' : 'LGX_BILL_OF_ENTRY_MISSING',
          `Customs clearance needs the seven shipment documents and a bill of entry`,
          { missingDocuments: missing, billOfEntry: !!c },
        );

      const clearedOn = v.clearedOn ?? todayIst();
      const seller = await this.org.legalEntity(s.buyer_legal_entity_id);
      const importer = await this.org.legalEntity(s.importer_legal_entity_id);
      // [ASM OD-07] transfer price = cost plus the markup configured in FIN (setting ic.markup_pct, per seller).
      const markupPct = Decimal.of(await this.ledger.setting(seller.id, 'ic.markup_pct'));
      const icCurrency = seller.functionalCurrency;
      const fx = await this.org.fxRate(icCurrency, importer.functionalCurrency, clearedOn);

      const lines = await shipmentLines(this.db, shipmentId, true);
      const moves: MovementInput[] = [];
      const out: Record<string, unknown>[] = [];
      for (const l of lines) {
        if (l.buyer_unit_cost === null)
          throw AppError.rule(
            'LGX_NOT_IN_TRANSIT',
            'A line has no in-transit cost; was the shipment departed?',
          );
        const unitCost = Decimal.of(l.buyer_unit_cost);
        const unitPrice = costPlus(unitCost, markupPct);
        const amount = unitPrice.mul(l.qty_shipped).round(4);
        const importerUnit = unitPrice.mul(fx).round(4);
        const importerValue = importerUnit.mul(l.qty_shipped).round(4);
        await updateRow(this.db, 'lgx.shipment_line', l.id, {
          icUnitPrice: unitPrice.toFixed(4),
          icCurrency,
          icAmount: amount.toFixed(4),
          importerUnitCost: importerUnit.toFixed(4),
          importerValue: importerValue.toFixed(4),
        });
        const common = {
          skuId: l.sku_id,
          locationId: s.in_transit_location_id,
          stockStatus: 'in_transit' as const,
          sourceType: SHIPMENT,
          sourceId: s.id,
          sourceLineId: l.id,
          businessDate: clearedOn,
        };
        moves.push(
          {
            ...common,
            movementType: 'ownership_transfer_out',
            ownerLegalEntityId: seller.id,
            qty: -l.qty_shipped,
          },
          {
            ...common,
            movementType: 'ownership_transfer_in',
            ownerLegalEntityId: importer.id,
            qty: l.qty_shipped,
            unitCost: importerUnit.toFixed(4),
          },
        );
        out.push({
          shipmentLineId: l.id,
          poLineId: l.po_line_id,
          skuId: l.sku_id,
          qty: l.qty_shipped,
          unitCost: unitCost.toFixed(4),
          unitPrice: unitPrice.toFixed(4),
          amount: amount.toFixed(4),
          currency: icCurrency,
          importerUnitCost: importerUnit.toFixed(4),
          importerValue: importerValue.toFixed(4),
        });
      }
      const posted = await this.stock.postMovements(moves);

      const now = new Date();
      await updateRow(this.db, 'lgx.customs_entry', c.id, {
        transferPriceMethod: 'cost_plus',
        transferMarkupPct: markupPct.toFixed(4),
        icCurrency,
        icFxRate: fx.toFixed(8),
        clearedOn,
        clearedAt: now,
        clearedBy: RequestContext.userId(),
      });
      const row = await transition(this.db, this.audit, s, 'clear', { clearedAt: now });
      await insertRow(this.db, 'lgx.shipment_event', {
        shipmentId,
        eventCode: 'customs_cleared',
        eventAt: now,
        note: `Bill of entry ${c.bill_of_entry_no}`,
        source: 'system',
        enteredBy: RequestContext.userId(),
      });
      const total = Decimal.sum(out.map((o) => o.amount as string));
      const totalInr = Decimal.sum(out.map((o) => o.importerValue as string));
      const payload = {
        shipmentId,
        shipmentNo: s.shipment_no,
        clearedOn,
        clearedAt: now.toISOString(),
        sellerEntityId: seller.id,
        buyerEntityId: importer.id,
        destinationLocationId: s.destination_location_id,
        billOfEntry: {
          no: c.bill_of_entry_no,
          date: c.be_date,
          portCode: c.port_code,
          assessableValueInr: c.assessable_value_inr,
          bcdAmount: c.bcd_amount,
          swsAmount: c.sws_amount,
          igstAmount: c.igst_amount,
          otherDutyAmount: c.other_duty_amount,
          igstRecoverable: c.igst_recoverable,
          dutyPaidOn: c.duty_paid_on,
        },
        transferPrice: {
          method: 'cost_plus',
          markupPct: markupPct.toFixed(4),
          currency: icCurrency,
          fxRate: fx.toFixed(8),
        },
        lines: out,
        total: total.toFixed(4),
        currency: icCurrency,
        totalFunctional: totalInr.toFixed(4),
        functionalCurrency: importer.functionalCurrency,
        movements: posted.map((m) => m.movementNo),
      };
      for (const type of CLEARED_EVENTS) await this.outbox.publish(type, SHIPMENT, shipmentId, payload);
      return { shipment: toApi(row), clearance: payload };
    });
  }
}

async function lockShipmentRead(db: Db, id: string) {
  const s = await db.one<{ importer_legal_entity_id: string }>(
    `SELECT importer_legal_entity_id FROM lgx.shipment WHERE id = $1`,
    [id],
  );
  if (!s) throw AppError.notFound('Shipment', id);
  return s;
}
