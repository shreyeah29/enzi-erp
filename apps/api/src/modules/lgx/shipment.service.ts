import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ExceptionService } from '../ctl/index.js';
import { StockService } from '../inv/index.js';
import { StyleService } from '../pim/index.js';
import { PoService } from '../src/index.js';
import type * as S from './lgx.schemas.js';
import { DiscrepancyService, WMS_DISCREPANCY } from './discrepancy.service.js';
import {
  DOC_TYPES,
  EDITABLE,
  missingDocuments,
  receiptDifferences,
  shipmentLifecycle,
  todayIst,
} from './lgx.rules.js';
import { FORWARDER_PORT, type ForwarderPort, type ShipmentRef } from './ports.js';
import {
  lockShipment,
  SHIPMENT,
  shipmentLines,
  type ShipmentLineRow,
  type ShipmentRow,
  transition,
} from './shipment-state.js';

interface PoLineInfo {
  id: string;
  poId: string;
  poNo: string;
  poStatus: string;
  skuId: string | null;
  unitPrice: string;
  currency: string;
  legalEntityId: string;
}

const OPEN_PO = ['approved', 'issued', 'in_production', 'partially_shipped'];

/**
 * Shipments (spec §4.7, §5.11, §6.4 W4): lines from the released quantity of one or many POs (consolidation) and
 * one PO across many shipments (split, AC-17), documents, manual tracking events, departure (SG-owned goods in
 * transit), arrival, late-shipment exceptions, and the receiving hooks WMS uses.
 */
@Injectable()
export class ShipmentService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(PoService) private readonly pos: PoService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
    @Inject(DiscrepancyService) private readonly discrepancies: DiscrepancyService,
    @Inject(FORWARDER_PORT) private readonly forwarder: ForwarderPort,
  ) {}

  // ======================================================================================
  // reads
  // ======================================================================================
  async list(q: z.infer<typeof S.ShipmentListQuery>) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.status) {
      params.push(q.status.split(','));
      where.push(`s.status = ANY($${params.length})`);
    }
    if (q.inTransit) where.push(`s.status IN ('departed','arrived')`);
    if (q.late)
      where.push(
        `((s.status IN ('planned','booked') AND s.etd < $${params.push(todayIst())}) OR (s.status = 'departed' AND s.eta < $${params.length}))`,
      );
    if (q.poId) {
      params.push(q.poId);
      where.push(
        `EXISTS (SELECT 1 FROM lgx.shipment_line l WHERE l.shipment_id = s.id AND l.po_id = $${params.length})`,
      );
    }
    where.push(
      scopeSql(
        await this.access.scopeFilter('lgx.shipment.view'),
        's.importer_legal_entity_id',
        null,
        params,
      ),
    );
    params.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT s.*, (SELECT coalesce(sum(qty_shipped),0) FROM lgx.shipment_line l WHERE l.shipment_id = s.id)::int AS total_qty,
           (SELECT count(*) FROM lgx.shipment_line l WHERE l.shipment_id = s.id)::int AS line_count
         FROM lgx.shipment s WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC LIMIT $${params.length}`,
        params,
      ),
    );
  }

  async row(id: string): Promise<ShipmentRow> {
    const s = await this.db.one<ShipmentRow>(`SELECT * FROM lgx.shipment WHERE id = $1`, [id]);
    if (!s) throw AppError.notFound('Shipment', id);
    return s;
  }

  async get(id: string) {
    const s = await this.row(id);
    await this.access.assert('lgx.shipment.view', { legalEntityId: s.importer_legal_entity_id });
    return this.view(s);
  }

  private async view(s: ShipmentRow) {
    const lines = await this.db.query(
      `SELECT l.*, k.sku_code, po.po_no FROM lgx.shipment_line l JOIN pim.sku k ON k.id = l.sku_id
       JOIN src.purchase_order po ON po.id = l.po_id WHERE l.shipment_id = $1 ORDER BY l.line_no`,
      [s.id],
    );
    const docs = await this.db.query<{ doc_type: string }>(
      `SELECT * FROM lgx.shipment_document WHERE shipment_id = $1 ORDER BY doc_type, created_at`,
      [s.id],
    );
    const events = await this.db.query(
      `SELECT * FROM lgx.shipment_event WHERE shipment_id = $1 ORDER BY event_at, created_at`,
      [s.id],
    );
    const customs = await this.db.one(`SELECT * FROM lgx.customs_entry WHERE shipment_id = $1`, [s.id]);
    const totals = lines.reduce(
      (t: { qty: number; cartons: number; weight: Decimal }, l) => ({
        qty: t.qty + Number(l.qty_shipped),
        cartons: t.cartons + Number(l.cartons ?? 0),
        weight: t.weight.add((l.gross_weight_kg as string | null) ?? '0'),
      }),
      { qty: 0, cartons: 0, weight: Decimal.ZERO },
    );
    return {
      ...toApi(s),
      lines: toApiAll(lines),
      totals: { qtyShipped: totals.qty, cartons: totals.cartons, grossWeightKg: totals.weight.toFixed(3) },
      documents: toApiAll(docs),
      documentChecklist: DOC_TYPES.map((t) => ({ docType: t, present: docs.some((d) => d.doc_type === t) })),
      missingDocuments: missingDocuments(docs.map((d) => d.doc_type)),
      events: toApiAll(events),
      customsEntry: customs ? toApi(customs) : null,
      allowedActions: shipmentLifecycle.allowedActions(s.status),
    };
  }

  private async lockForWrite(id: string, perm = 'lgx.shipment.manage') {
    const s = await lockShipment(this.db, id);
    await this.access.assert(perm, { legalEntityId: s.importer_legal_entity_id });
    return s;
  }

  // ======================================================================================
  // create / update
  // ======================================================================================
  async create(v: S.ShipmentIn) {
    return this.db.tx(async () => {
      const dest = await this.org.location(v.destinationLocationId);
      if (dest.type !== 'warehouse')
        throw AppError.rule('LGX_DESTINATION', 'The destination must be a warehouse location');
      const importer = v.importerLegalEntityId ?? dest.legalEntityId;
      await this.access.assert('lgx.shipment.manage', { legalEntityId: importer });
      if (dest.legalEntityId !== importer)
        throw AppError.rule('LGX_DESTINATION', 'The destination warehouse must belong to the importer');
      if (!(await this.org.legalEntity(importer)).holdsStock)
        throw AppError.rule('LGX_IMPORTER', 'The importer must be an entity that holds stock (ENZI India)');
      let buyer = v.buyerLegalEntityId;
      if (!buyer && v.lines.length)
        buyer = ((await this.pos.line(v.lines[0]!.poLineId)) as unknown as PoLineInfo).legalEntityId;
      if (!buyer)
        throw AppError.badRequest('LGX_BUYER', 'buyerLegalEntityId is required when no lines are given');
      if (buyer === importer)
        throw AppError.rule('LGX_BUYER', 'The buyer (SG) and the importer (IN) must be different entities');
      await this.org.legalEntity(buyer);
      const inTransit = await this.inTransitLocation(v.inTransitLocationId, importer);
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('lgx.shipment_seq')::text AS n`);
      const s = await insertRow<ShipmentRow>(this.db, 'lgx.shipment', {
        shipmentNo: `SHP-${seq!.n.padStart(6, '0')}`,
        mode: v.mode,
        isUrgent: v.isUrgent,
        originCountry: v.originCountry,
        originPort: v.originPort,
        destinationPort: v.destinationPort,
        destinationLocationId: dest.id,
        inTransitLocationId: inTransit,
        forwarderSupplierId: v.forwarderSupplierId,
        carrierSupplierId: v.carrierSupplierId,
        customsBrokerSupplierId: v.customsBrokerSupplierId,
        blAwbNo: v.blAwbNo,
        etd: v.etd,
        eta: v.eta,
        buyerLegalEntityId: buyer,
        importerLegalEntityId: importer,
        notes: v.notes,
      });
      await this.audit.record({ action: 'create', subjectType: SHIPMENT, subjectId: s.id, after: s });
      if (v.lines.length) await this.insertLines(s, v.lines);
      return this.view(await this.row(s.id));
    });
  }

  /** The virtual in-transit location for SG-owned goods (§5.10.4 import_in_transit). */
  private async inTransitLocation(id: string | undefined, importer: string): Promise<string> {
    if (id) {
      const l = await this.org.location(id);
      if (l.type !== 'in_transit' && l.type !== 'customs')
        throw AppError.rule('LGX_IN_TRANSIT_LOCATION', 'Use a virtual in-transit or customs location');
      return l.id;
    }
    const r = await this.db.one<{ id: string }>(
      `SELECT id FROM org.location WHERE type = 'in_transit' AND legal_entity_id = $1 AND status = 'active'
       ORDER BY created_at LIMIT 1`,
      [importer],
    );
    if (!r)
      throw AppError.rule(
        'LGX_IN_TRANSIT_LOCATION',
        'The importer has no virtual in-transit location; create one or pass inTransitLocationId',
      );
    return r.id;
  }

  async update(id: string, v: z.infer<typeof S.ShipmentPatch>, version?: number) {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      if (['received', 'costed', 'closed', 'cancelled'].includes(s.status))
        throw AppError.rule('LGX_SHIPMENT_LOCKED', `A ${s.status} shipment cannot be edited`);
      const row = await updateRow<ShipmentRow>(this.db, 'lgx.shipment', id, v, version);
      await this.audit.record({
        action: 'update',
        subjectType: SHIPMENT,
        subjectId: id,
        before: s,
        after: row,
      });
      return this.view(row);
    });
  }

  async addLines(id: string, v: z.infer<typeof S.LinesIn>) {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      await this.insertLines(s, v.lines);
      return this.view(await this.row(id));
    });
  }

  private async insertLines(s: ShipmentRow, lines: S.LineIn[]) {
    if (!EDITABLE.includes(s.status))
      throw AppError.rule('LGX_LINES_LOCKED', `Lines cannot change once the shipment is ${s.status}`);
    const existing = await shipmentLines(this.db, s.id, true);
    const seen = new Set(existing.map((l) => l.po_line_id));
    let lineNo = existing.reduce((m, l) => Math.max(m, l.line_no), 0);
    const skuIds: string[] = [];
    const infos: PoLineInfo[] = [];
    for (const l of lines) {
      if (seen.has(l.poLineId))
        throw AppError.rule(
          'LGX_DUPLICATE_PO_LINE',
          'A PO line can appear once per shipment; change its quantity',
          {
            poLineId: l.poLineId,
          },
        );
      seen.add(l.poLineId);
      const info = (await this.pos.line(l.poLineId)) as unknown as PoLineInfo;
      if (!info.skuId)
        throw AppError.rule('LGX_NOT_FINISHED_GOODS', 'Only finished-goods PO lines (SKUs) can be shipped', {
          poLineId: l.poLineId,
        });
      if (!OPEN_PO.includes(info.poStatus))
        throw AppError.rule('LGX_PO_NOT_OPEN', `PO ${info.poNo} is ${info.poStatus}`, { poId: info.poId });
      if (info.legalEntityId !== s.buyer_legal_entity_id)
        throw AppError.rule('LGX_BUYER_MISMATCH', `PO ${info.poNo} was bought by another legal entity`, {
          poId: info.poId,
        });
      infos.push(info);
      skuIds.push(info.skuId);
    }
    await this.assertShippable(lines.map((l) => ({ poLineId: l.poLineId, qty: l.qty })));
    const skus = new Map(
      ((await this.styles.skuInfo(skuIds)) as { id: string; unitWeightKg: string | null }[]).map((k) => [
        k.id,
        k,
      ]),
    );
    for (const [i, l] of lines.entries()) {
      const info = infos[i]!;
      const unitWeight = skus.get(info.skuId!)?.unitWeightKg;
      const row = await insertRow(this.db, 'lgx.shipment_line', {
        shipmentId: s.id,
        lineNo: ++lineNo,
        poId: info.poId,
        poLineId: info.id,
        skuId: info.skuId,
        qtyShipped: l.qty,
        cartons: l.cartons,
        grossWeightKg: l.grossWeightKg ?? (unitWeight ? Decimal.of(unitWeight).mul(l.qty).toFixed(3) : null),
        netWeightKg: l.netWeightKg,
        fobUnitPrice: info.unitPrice,
        fobValue: Decimal.of(info.unitPrice).mul(l.qty).toFixed(4),
        fobCurrency: info.currency,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'lgx.shipment_line',
        subjectId: row.id as string,
        after: row,
      });
    }
  }

  /**
   * Shipped quantity per PO line must not exceed released minus already shipped (§4.7 (c), AC-14/AC-17). SRC counts
   * departed shipments; this adds the quantity on every other live LGX shipment (planned, booked, or departed but not
   * yet counted by SRC) so two drafts cannot both claim the same released quantity. Then SRC's assertShippable rules.
   */
  private async assertShippable(changes: { poLineId: string; qty: number }[], excludeLineIds: string[] = []) {
    const byLine = new Map<string, number>();
    for (const c of changes) byLine.set(c.poLineId, (byLine.get(c.poLineId) ?? 0) + c.qty);
    const check: { poLineId: string; qty: string }[] = [];
    for (const [poLineId, qty] of byLine) {
      const r = await this.db.one<{ n: string }>(
        `SELECT coalesce(sum(l.qty_shipped),0)::text AS n FROM lgx.shipment_line l JOIN lgx.shipment s ON s.id = l.shipment_id
         WHERE l.po_line_id = $1 AND s.status <> 'cancelled' AND NOT (l.id = ANY($2::uuid[]))`,
        [poLineId, excludeLineIds],
      );
      const lgxTotal = Decimal.of(r!.n).add(qty);
      const f = await this.pos.releasedQty(poLineId);
      // SRC already counts departed quantity in qtyShipped; what LGX holds beyond that is still pending there.
      const pending = lgxTotal.sub(f.qtyShipped);
      if (pending.gt(0)) check.push({ poLineId, qty: pending.toString() });
    }
    await this.pos.assertShippable(check);
  }

  async updateLine(id: string, lineId: string, v: z.infer<typeof S.LinePatch>) {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      if (!EDITABLE.includes(s.status))
        throw AppError.rule('LGX_LINES_LOCKED', `Lines cannot change once the shipment is ${s.status}`);
      const l = (await shipmentLines(this.db, id, true)).find((x) => x.id === lineId);
      if (!l) throw AppError.notFound('Shipment line', lineId);
      const patch: Record<string, unknown> = { ...v };
      if (v.qty !== undefined && v.qty !== l.qty_shipped) {
        if (v.qty > l.qty_shipped)
          await this.assertShippable([{ poLineId: l.po_line_id, qty: v.qty }], [l.id]);
        patch.fobValue = Decimal.of(l.fob_unit_price).mul(v.qty).toFixed(4);
        if (v.grossWeightKg === undefined && l.gross_weight_kg)
          patch.grossWeightKg = Decimal.of(l.gross_weight_kg).mul(v.qty).div(l.qty_shipped).toFixed(3);
      }
      const row = await updateRow(this.db, 'lgx.shipment_line', lineId, patch);
      await this.audit.record({
        action: 'update',
        subjectType: 'lgx.shipment_line',
        subjectId: lineId,
        before: l,
        after: row,
      });
      return this.view(await this.row(id));
    });
  }

  async deleteLine(id: string, lineId: string) {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      if (!EDITABLE.includes(s.status))
        throw AppError.rule('LGX_LINES_LOCKED', `Lines cannot change once the shipment is ${s.status}`);
      const r = await this.db.query(
        `DELETE FROM lgx.shipment_line WHERE id = $1 AND shipment_id = $2 RETURNING *`,
        [lineId, id],
      );
      if (!r[0]) throw AppError.notFound('Shipment line', lineId);
      await this.audit.record({
        action: 'delete',
        subjectType: 'lgx.shipment_line',
        subjectId: lineId,
        before: r[0],
      });
      return this.view(await this.row(id));
    });
  }

  // ======================================================================================
  // lifecycle
  // ======================================================================================
  private ref(s: ShipmentRow): ShipmentRef {
    return {
      shipmentId: s.id,
      shipmentNo: s.shipment_no,
      mode: s.mode,
      blAwbNo: s.bl_awb_no,
      forwarderSupplierId: s.forwarder_supplier_id,
    };
  }

  async book(id: string, v: z.infer<typeof S.BookIn>) {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      if (!(await shipmentLines(this.db, id)).length)
        throw AppError.rule('LGX_NO_LINES', 'Add lines before booking the shipment');
      const b = await this.forwarder.book(this.ref(s), v.bookingRef);
      const row = await transition(this.db, this.audit, s, 'book', {
        bookingRef: b.bookingRef,
        etd: v.etd ?? s.etd,
        eta: v.eta ?? s.eta,
      });
      await this.systemEvent(row.id, 'booked', b.bookingRef ? `Booking ${b.bookingRef}` : null);
      return this.view(row);
    });
  }

  /**
   * Goods leave the factory (§6.4): quantities are re-checked against released, every line posts INV
   * `import_in_transit` (+ in_transit at the virtual location, owner SG, valued at the PO price in SG's currency), and
   * `lgx.shipment.departed` carries {shipmentId, lines:[{poLineId, qty}]} for SRC's shipped quantities.
   */
  async depart(id: string, v: z.infer<typeof S.DepartIn>) {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      const allowed = shipmentLifecycle.transition(s.status, 'depart');
      if (!allowed.ok) throw AppError.conflict(allowed.code, allowed.message, allowed.details);
      const lines = await shipmentLines(this.db, id, true);
      if (!lines.length) throw AppError.rule('LGX_NO_LINES', 'The shipment has no lines');
      // Re-check against released: every live LGX line (this shipment's included) is already in the total.
      await this.assertShippable(lines.map((l) => ({ poLineId: l.po_line_id, qty: 0 })));
      const atd = v.atd ?? todayIst();
      const buyer = await this.org.legalEntity(s.buyer_legal_entity_id);
      const costs: { line: ShipmentLineRow; unitCost: string }[] = [];
      for (const l of lines) {
        const fx = await this.org.fxRate(l.fob_currency, buyer.functionalCurrency, atd);
        costs.push({ line: l, unitCost: Decimal.of(l.fob_unit_price).mul(fx).round(4).toFixed(4) });
      }
      const moves = await this.stock.postMovements(
        costs.map((c) => ({
          movementType: 'import_in_transit' as const,
          skuId: c.line.sku_id,
          locationId: s.in_transit_location_id,
          stockStatus: 'in_transit' as const,
          ownerLegalEntityId: s.buyer_legal_entity_id,
          qty: c.line.qty_shipped,
          unitCost: c.unitCost,
          sourceType: SHIPMENT,
          sourceId: s.id,
          sourceLineId: c.line.id,
          businessDate: atd,
        })),
      );
      for (const c of costs)
        await updateRow(this.db, 'lgx.shipment_line', c.line.id, { buyerUnitCost: c.unitCost });
      const row = await transition(this.db, this.audit, s, 'depart', {
        atd,
        departedAt: new Date(),
        blAwbNo: v.blAwbNo ?? s.bl_awb_no,
        eta: v.eta ?? s.eta,
      });
      await this.systemEvent(row.id, 'departed', null);
      await this.outbox.publish('lgx.shipment.departed', SHIPMENT, s.id, {
        shipmentId: s.id,
        shipmentNo: s.shipment_no,
        mode: s.mode,
        atd,
        eta: row.eta,
        buyerLegalEntityId: s.buyer_legal_entity_id,
        importerLegalEntityId: s.importer_legal_entity_id,
        lines: lines.map((l) => ({
          shipmentLineId: l.id,
          poLineId: l.po_line_id,
          skuId: l.sku_id,
          qty: String(l.qty_shipped),
        })),
        movements: moves.map((m) => m.movementNo),
      });
      return this.view(row);
    });
  }

  async arrive(id: string, v: z.infer<typeof S.ArriveIn>) {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      const ata = v.ata ?? todayIst();
      const row = await transition(this.db, this.audit, s, 'arrive', { ata, arrivedAt: new Date() });
      await this.systemEvent(row.id, 'arrived', null);
      await this.exceptions.resolveForSource('late_shipment', SHIPMENT, s.id, 'FIXED', `Arrived on ${ata}`);
      await this.outbox.publish('lgx.shipment.arrived', SHIPMENT, s.id, {
        shipmentId: s.id,
        shipmentNo: s.shipment_no,
        ata,
        destinationLocationId: s.destination_location_id,
      });
      return this.view(row);
    });
  }

  async cancel(id: string, note: string) {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      const row = await transition(this.db, this.audit, s, 'cancel', {
        cancelledAt: new Date(),
        notes: note,
      });
      await this.exceptions.resolveForSource(
        'late_shipment',
        SHIPMENT,
        s.id,
        'ACCEPTED',
        'Shipment cancelled',
      );
      return this.view(row);
    });
  }

  // ======================================================================================
  // documents and events
  // ======================================================================================
  async addDocument(id: string, v: z.infer<typeof S.DocumentIn>) {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      if (['closed', 'cancelled'].includes(s.status))
        throw AppError.rule('LGX_SHIPMENT_LOCKED', `A ${s.status} shipment cannot take documents`);
      const dup = await this.db.one(
        `SELECT 1 FROM lgx.shipment_document WHERE shipment_id = $1 AND doc_type = $2 AND doc_no = $3`,
        [id, v.docType, v.docNo],
      );
      if (dup) throw AppError.conflict('LGX_DOCUMENT_EXISTS', `${v.docType} ${v.docNo} is already recorded`);
      const att = await this.files.attach({
        fileId: v.fileId,
        subjectType: SHIPMENT,
        subjectId: id,
        purpose: 'shipment_doc',
        caption: `${v.docType} ${v.docNo}`,
        sortOrder: DOC_TYPES.indexOf(v.docType),
      });
      const row = await insertRow(this.db, 'lgx.shipment_document', {
        shipmentId: id,
        ...v,
        attachmentId: att.id,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'lgx.shipment_document',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async documents(id: string) {
    await this.get(id);
    return toApiAll(
      await this.db.query(
        `SELECT d.*, f.original_name, f.mime_type FROM lgx.shipment_document d JOIN doc.file_object f ON f.id = d.file_id
         WHERE d.shipment_id = $1 ORDER BY d.doc_type, d.created_at`,
        [id],
      ),
    );
  }

  async addEvent(id: string, v: z.infer<typeof S.EventIn>, source: 'manual' | 'forwarder' = 'manual') {
    return this.db.tx(async () => {
      const s = await this.lockForWrite(id);
      if (['closed', 'cancelled'].includes(s.status))
        throw AppError.rule('LGX_SHIPMENT_LOCKED', `A ${s.status} shipment cannot take events`);
      const row = await insertRow(this.db, 'lgx.shipment_event', {
        shipmentId: id,
        eventCode: v.eventCode,
        eventAt: v.eventAt,
        locationText: v.locationText,
        note: v.note,
        revisedEta: v.revisedEta,
        source,
        enteredBy: RequestContext.userId(),
      });
      if (v.revisedEta && v.revisedEta !== s.eta) {
        await updateRow(this.db, 'lgx.shipment', id, { eta: v.revisedEta });
        await this.audit.record({
          action: 'update',
          subjectType: SHIPMENT,
          subjectId: id,
          before: { eta: s.eta },
          after: { eta: v.revisedEta, eventId: row.id },
        });
      }
      return toApi(row);
    });
  }

  /** Pull updates from the forwarder port (manual forwarder: none, DQ 5.4). */
  async syncTracking(id: string) {
    const s = await this.row(id);
    await this.access.assert('lgx.shipment.manage', { legalEntityId: s.importer_legal_entity_id });
    const updates = await this.forwarder.trackingUpdates(this.ref(s));
    for (const u of updates)
      await this.addEvent(
        id,
        {
          eventCode: u.eventCode as z.infer<typeof S.EventIn>['eventCode'],
          eventAt: u.eventAt,
          locationText: u.locationText ?? undefined,
          note: u.note ?? undefined,
          revisedEta: u.revisedEta ?? undefined,
        },
        'forwarder',
      );
    return { imported: updates.length, forwarder: this.forwarder.name };
  }

  private async systemEvent(shipmentId: string, code: string, note: string | null) {
    await insertRow(this.db, 'lgx.shipment_event', {
      shipmentId,
      eventCode: code,
      eventAt: new Date(),
      note,
      source: 'system',
      enteredBy: RequestContext.userId(),
    });
  }

  // ======================================================================================
  // late shipments (daily 05:00, §7.9)
  // ======================================================================================
  /**
   * A shipment is late against plan when it has not departed by its ETD, or has departed and not arrived by its ETA
   * [OWN DQ 11.2]. Raises a `late_shipment` exception (idempotent per open shipment). Returns the number raised.
   */
  async flagLate(today = todayIst()): Promise<{ checked: number; raised: number }> {
    const late = await this.db.query<ShipmentRow>(
      `SELECT * FROM lgx.shipment WHERE (status IN ('planned','booked') AND etd < $1) OR (status = 'departed' AND eta < $1)
       ORDER BY created_at`,
      [today],
    );
    let raised = 0;
    for (const s of late)
      await this.db.tx(async () => {
        const notDeparted = s.status === 'planned' || s.status === 'booked';
        const planned = notDeparted ? s.etd : s.eta;
        const days = Math.round((Date.parse(today) - Date.parse(planned!)) / 86400_000);
        const ex = await this.exceptions.raise({
          exceptionType: 'late_shipment',
          sourceType: SHIPMENT,
          sourceId: s.id,
          title: `Shipment ${s.shipment_no} ${notDeparted ? 'not departed by ETD' : 'not arrived by ETA'} ${planned} (${days} day(s) late)`,
          legalEntityId: s.importer_legal_entity_id,
          locationId: s.destination_location_id,
          data: { shipmentId: s.id, status: s.status, etd: s.etd, eta: s.eta, daysLate: days },
        });
        if (!ex.duplicate) {
          raised++;
          await updateRow(this.db, 'lgx.shipment', s.id, { lateFlaggedAt: new Date() });
        }
      });
    return { checked: late.length, raised };
  }

  // ======================================================================================
  // receiving (WMS, §6.4)
  // ======================================================================================
  /**
   * What WMS receives against: the cleared shipment's lines with their shipped and already-received quantities, and
   * where the stock sits (IN-owned, in_transit at the virtual location) for the `import_receipt` movement.
   */
  async linesForReceipt(shipmentId: string) {
    const s = await this.row(shipmentId);
    if (s.status !== 'customs_cleared')
      throw AppError.rule(
        'LGX_NOT_RECEIVABLE',
        `Shipment ${s.shipment_no} is ${s.status}; goods are received after customs clearance`,
      );
    const lines = await this.db.query(
      `SELECT l.id AS shipment_line_id, l.line_no, l.po_id, l.po_line_id, l.sku_id, k.sku_code, l.qty_shipped, l.cartons,
         l.qty_received, l.qty_damaged, greatest(l.qty_shipped - l.qty_received, 0) AS qty_outstanding, l.importer_unit_cost
       FROM lgx.shipment_line l JOIN pim.sku k ON k.id = l.sku_id WHERE l.shipment_id = $1 ORDER BY l.line_no`,
      [shipmentId],
    );
    return {
      shipmentId: s.id,
      shipmentNo: s.shipment_no,
      status: s.status,
      destinationLocationId: s.destination_location_id,
      inTransitLocationId: s.in_transit_location_id,
      ownerLegalEntityId: s.importer_legal_entity_id,
      stockStatus: 'in_transit',
      lines: toApiAll(lines),
    };
  }

  /**
   * WMS reports received quantities (idempotent per source receipt). With `complete`, the shipment moves to
   * `received` and, unless WMS raised them itself (`raiseDiscrepancies: false`), shipped vs received differences
   * become discrepancies (short / damaged / excess). Stock movements (`import_receipt`) and SRC received quantities
   * belong to WMS; LGX keeps the shipment view.
   */
  async recordReceived(shipmentId: string, v: S.ReceiptIn, opts: { raiseDiscrepancies?: boolean } = {}) {
    return this.db.tx(async () => {
      const s = await lockShipment(this.db, shipmentId);
      const prior = await this.db.one(
        `SELECT 1 FROM lgx.shipment_receipt WHERE source_type = $1 AND source_id = $2`,
        [v.sourceType, v.sourceId],
      );
      if (prior) return this.receiptSummary(s.id);
      if (s.status !== 'customs_cleared')
        throw AppError.rule(
          'LGX_NOT_RECEIVABLE',
          `Shipment ${s.shipment_no} is ${s.status}, not customs_cleared`,
        );
      const lines = await shipmentLines(this.db, s.id, true);
      const resolved: { line: ShipmentLineRow; qtyReceived: number; qtyDamaged: number }[] = [];
      for (const r of v.lines) {
        const line =
          (r.shipmentLineId && lines.find((l) => l.id === r.shipmentLineId)) ||
          (r.poLineId && lines.find((l) => l.po_line_id === r.poLineId)) ||
          (r.skuId && lines.find((l) => l.sku_id === r.skuId));
        if (!line)
          throw AppError.rule('LGX_RECEIPT_LINE', 'A received line does not match any shipment line', {
            ...r,
          });
        if (r.qtyDamaged > r.qtyReceived)
          throw AppError.badRequest('LGX_RECEIPT_QTY', 'Damaged quantity is part of the received quantity');
        resolved.push({ line, qtyReceived: r.qtyReceived, qtyDamaged: r.qtyDamaged });
      }
      await insertRow(this.db, 'lgx.shipment_receipt', {
        shipmentId: s.id,
        sourceType: v.sourceType,
        sourceId: v.sourceId,
        lines: resolved.map((r) => ({
          shipmentLineId: r.line.id,
          qtyReceived: r.qtyReceived,
          qtyDamaged: r.qtyDamaged,
        })),
        completes: v.complete,
      });
      for (const r of resolved) {
        r.line.qty_received += r.qtyReceived;
        r.line.qty_damaged += r.qtyDamaged;
        await updateRow(this.db, 'lgx.shipment_line', r.line.id, {
          qtyReceived: r.line.qty_received,
          qtyDamaged: r.line.qty_damaged,
        });
      }
      await this.audit.record({
        action: 'update',
        subjectType: SHIPMENT,
        subjectId: s.id,
        after: {
          receipt: { sourceType: v.sourceType, sourceId: v.sourceId, complete: v.complete },
          lines: v.lines,
        },
      });
      if (v.complete) {
        const source = { type: v.sourceType, id: v.sourceId };
        if (opts.raiseDiscrepancies ?? true)
          for (const l of lines)
            for (const d of receiptDifferences({
              shipped: l.qty_shipped,
              received: l.qty_received,
              damaged: l.qty_damaged,
            }))
              await this.discrepancies.raise(
                s,
                { shipmentLineId: l.id, discrepancyType: d.type, qty: d.qty },
                source,
              );
        await transition(this.db, this.audit, s, 'receive', { receivedAt: new Date() });
        await this.systemEvent(s.id, 'received', null);
      }
      return this.receiptSummary(s.id);
    });
  }

  /** `wms.receipt.completed` for a shipment: record the received quantities (WMS raised the discrepancies). */
  async onWmsReceiptCompleted(e: {
    receiptId: string;
    shipmentId: string;
    lines: {
      poLineId?: string | null;
      skuId?: string | null;
      qtyReceived?: string | number;
      qtyDamaged?: string | number;
    }[];
  }) {
    const s = await this.db.one<ShipmentRow>(`SELECT * FROM lgx.shipment WHERE id = $1`, [e.shipmentId]);
    if (!s || s.status !== 'customs_cleared') return null; // not an LGX shipment, or already received
    const lines = await shipmentLines(this.db, s.id);
    const known = (l: (typeof e.lines)[number]) =>
      lines.some((x) => (l.poLineId && x.po_line_id === l.poLineId) || (l.skuId && x.sku_id === l.skuId));
    return this.recordReceived(
      s.id,
      {
        sourceType: 'wms.inbound_receipt',
        sourceId: e.receiptId,
        complete: true,
        lines: e.lines.filter(known).map((l) => ({
          poLineId: l.poLineId ?? undefined,
          skuId: l.skuId ?? undefined,
          qtyReceived: Math.round(Number(l.qtyReceived ?? 0)),
          qtyDamaged: Math.round(Number(l.qtyDamaged ?? 0)),
        })),
      },
      { raiseDiscrepancies: false },
    );
  }

  /** `wms.discrepancy.raised` for a shipment receipt: keep it on the shipment for the carrier claim (DQ 5.8). */
  async onWmsDiscrepancy(e: {
    discrepancyId: string;
    shipmentId: string;
    poLineId?: string | null;
    skuId?: string | null;
    type: 'short' | 'damaged' | 'excess';
    qty: string | number;
    exceptionId?: string | null;
  }) {
    const s = await this.db.one<ShipmentRow>(`SELECT * FROM lgx.shipment WHERE id = $1`, [e.shipmentId]);
    if (!s) return null;
    const lines = await shipmentLines(this.db, s.id);
    const line =
      (e.poLineId && lines.find((l) => l.po_line_id === e.poLineId)) ||
      (e.skuId && lines.find((l) => l.sku_id === e.skuId));
    const qty = Math.round(Number(e.qty));
    if (!line || qty <= 0) return null; // an item that was never on the shipment stays a WMS-only discrepancy
    return this.discrepancies.raise(
      s,
      { shipmentLineId: line.id, discrepancyType: e.type, qty },
      { type: WMS_DISCREPANCY, id: e.discrepancyId },
      e.exceptionId ?? null,
    );
  }

  private async receiptSummary(shipmentId: string) {
    const s = await this.row(shipmentId);
    const lines = await shipmentLines(this.db, shipmentId);
    const discrepancies = await this.db.query(
      `SELECT * FROM lgx.discrepancy WHERE shipment_id = $1 ORDER BY created_at, id`,
      [shipmentId],
    );
    return {
      shipmentId,
      status: s.status,
      lines: lines.map((l) => ({
        shipmentLineId: l.id,
        poLineId: l.po_line_id,
        skuId: l.sku_id,
        qtyShipped: l.qty_shipped,
        qtyReceived: l.qty_received,
        qtyDamaged: l.qty_damaged,
      })),
      discrepancies: toApiAll(discrepancies),
    };
  }
}
