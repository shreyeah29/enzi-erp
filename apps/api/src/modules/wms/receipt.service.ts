import { Inject, Injectable } from '@nestjs/common';
import { Decimal, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ExceptionService } from '../ctl/index.js';
import { type MovementInput, type MovementType, StockService } from '../inv/index.js';
import { PoService } from '../src/index.js';
import { BinWorkService } from './bin-work.service.js';
import { THREE_PL_PORT, type ThreePlPort } from './three-pl.port.js';
import type * as S from './wms.schemas.js';

type Status = 'open' | 'receiving' | 'completed' | 'completed_with_variance';
type Action = 'scan' | 'complete' | 'complete_with_variance';

/** Inbound receipt lifecycle (spec §5.12). */
export const ReceiptMachine = new StateMachine<Status, Action>('Inbound receipt', {
  scan: { from: ['open'], to: 'receiving' },
  complete: { from: ['open', 'receiving'], to: 'completed' },
  complete_with_variance: { from: ['open', 'receiving'], to: 'completed_with_variance' },
});

export interface ReceiptRow {
  id: string;
  receipt_no: string;
  location_id: string;
  source_type: 'shipment' | 'transfer' | 'customer_return' | 'rto' | 'material_po';
  source_id: string;
  in_transit_location_id: string | null;
  quarantine_bin_id: string;
  damaged_bin_id: string;
  status: Status;
  inspection_status: 'pending' | 'released';
  row_version: number;
}
export interface ReceiptLineRow {
  id: string;
  receipt_id: string;
  line_no: number;
  sku_id: string | null;
  material_id: string | null;
  po_line_id: string | null;
  qty_expected: string;
  qty_received: string;
  qty_damaged: string;
  qty_excess: string;
  qty_short: string;
  unit_cost: string | null;
  bin_id: string | null;
  qty_released: string;
  qty_rejected: string;
}
interface DiscrepancyRow {
  id: string;
  discrepancy_no: string;
  receipt_id: string;
  receipt_line_id: string;
  discrepancy_type: 'short' | 'damaged' | 'excess';
  qty: string;
  status: 'open' | 'resolved';
  exception_id: string | null;
}

export const RECEIPT_SUBJECT = 'wms.inbound_receipt';
export const DISCREPANCY_SUBJECT = 'wms.receipt_discrepancy';

/** The INV movement that brings each kind of receipt into stock (spec §5.10.4). */
const MOVEMENT_FOR: Record<ReceiptRow['source_type'], MovementType> = {
  shipment: 'import_receipt',
  material_po: 'material_purchase_receipt',
  customer_return: 'sale_return',
  rto: 'rto_receipt',
  transfer: 'transfer_receipt',
};

const D = (v: string | number | null | undefined) => Decimal.of(v ?? 0);

/**
 * Inbound receipts / GRN (spec §4.9, §6.4 W4): scan cartons and units against what was shipped, then complete.
 * Completion posts the goods into the quarantine bin (damaged units into the damaged bin) through INV, records the
 * received quantity on SRC PO lines, and turns every short, damaged or excess line into a discrepancy with an open
 * `stock_difference` exception (AC-21). The receipt check (QA) releases quarantined stock into putaway tasks.
 */
@Injectable()
export class ReceiptService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(PoService) private readonly pos: PoService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
    @Inject(THREE_PL_PORT) private readonly tpl: ThreePlPort,
    @Inject(BinWorkService) private readonly binWork: BinWorkService,
  ) {}

  private async assertAt(perm: string, locationId: string) {
    const loc = await this.org.location(locationId);
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId });
    return loc;
  }

  // =====================================================================================================
  // reads
  // =====================================================================================================
  async list(q: z.infer<typeof S.ReceiptListQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('wms.receipt.view'), null, 'r.location_id', p)];
    if (q.locationId) where.push(`r.location_id = $${p.push(q.locationId)}`);
    if (q.status) where.push(`r.status = ANY($${p.push(q.status.split(','))}::text[])`);
    if (q.sourceId) where.push(`r.source_id = $${p.push(q.sourceId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT r.*, (SELECT count(*)::int FROM wms.inbound_receipt_line l WHERE l.receipt_id = r.id) AS line_count,
           (SELECT count(*)::int FROM wms.receipt_discrepancy d WHERE d.receipt_id = r.id AND d.status = 'open') AS open_discrepancies
         FROM wms.inbound_receipt r WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  async get(id: string) {
    const r = await this.db.one<ReceiptRow>(`SELECT * FROM wms.inbound_receipt WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Receipt', id);
    await this.assertAt('wms.receipt.view', r.location_id);
    const lines = await this.db.query<ReceiptLineRow>(
      `SELECT * FROM wms.inbound_receipt_line WHERE receipt_id = $1 ORDER BY line_no`,
      [id],
    );
    const skuIds = lines.flatMap((l) => (l.sku_id ? [l.sku_id] : []));
    const codes = new Map((await this.stock.skuInfo(skuIds)).map((s) => [s.id, s.skuCode]));
    const scans = await this.db.one<{ units: string; cartons: number }>(
      `SELECT coalesce(sum(qty), 0)::text AS units, count(DISTINCT carton_no)::int AS cartons FROM wms.receipt_scan WHERE receipt_id = $1`,
      [id],
    );
    return {
      ...toApi(r),
      scannedUnits: scans!.units,
      scannedCartons: scans!.cartons,
      lines: lines.map((l) => ({ ...toApi(l), skuCode: l.sku_id ? (codes.get(l.sku_id) ?? null) : null })),
      discrepancies: await this.discrepanciesOf(id),
      allowedActions: ReceiptMachine.allowedActions(r.status),
    };
  }

  private async discrepanciesOf(receiptId: string) {
    const rows = await this.db.query<DiscrepancyRow>(
      `SELECT * FROM wms.receipt_discrepancy WHERE receipt_id = $1 ORDER BY discrepancy_no`,
      [receiptId],
    );
    const out = [];
    for (const d of rows)
      out.push({ ...toApi(d), photos: await this.files.attachments(DISCREPANCY_SUBJECT, d.id) });
    return out;
  }

  // =====================================================================================================
  // create, scan, complete
  // =====================================================================================================
  async create(v: z.infer<typeof S.ReceiptIn>) {
    const loc = await this.assertAt('wms.receipt.create', v.locationId);
    if (loc.type !== 'warehouse')
      throw AppError.rule('WMS_NOT_A_WAREHOUSE', 'Receipts are taken at a warehouse location');
    if (v.inTransitLocationId) {
      const t = await this.org.location(v.inTransitLocationId);
      if (t.type !== 'in_transit' && t.type !== 'customs')
        throw AppError.rule(
          'WMS_IN_TRANSIT_LOCATION',
          'The in-transit location must be a virtual in-transit or customs location',
        );
    }
    const lines: {
      skuId: string | null;
      materialId: string | null;
      poLineId: string | null;
      qtyExpected: string;
      unitCost: string | null;
    }[] = [];
    for (const l of v.lines) {
      let skuId = l.skuId ?? null;
      let materialId = l.materialId ?? null;
      if (l.poLineId) {
        const pl = await this.pos.line(l.poLineId);
        const plSku = (pl.skuId as string | null) ?? null;
        const plMat = (pl.materialId as string | null) ?? null;
        if ((skuId && skuId !== plSku) || (materialId && materialId !== plMat))
          throw AppError.rule('WMS_PO_LINE_ITEM', 'The item does not match the PO line', {
            poLineId: l.poLineId,
          });
        if (v.sourceType === 'material_po' && pl.poId !== v.sourceId)
          throw AppError.rule('WMS_PO_LINE_SOURCE', 'The PO line is not on this purchase order', {
            poLineId: l.poLineId,
          });
        skuId = plSku;
        materialId = plMat;
      } else if (v.sourceType === 'material_po')
        throw AppError.badRequest('WMS_PO_LINE_REQUIRED', 'A material PO receipt line needs its poLineId');
      lines.push({
        skuId,
        materialId,
        poLineId: l.poLineId ?? null,
        qtyExpected: D(l.qtyExpected).toFixed(3),
        unitCost: l.unitCost ?? null,
      });
    }
    const skuIds = lines.flatMap((l) => (l.skuId ? [l.skuId] : []));
    if ((await this.stock.skuInfo([...new Set(skuIds)])).length !== new Set(skuIds).size)
      throw AppError.notFound('SKU');
    const poLines = lines.flatMap((l) => (l.poLineId ? [l.poLineId] : []));
    if (new Set(poLines).size !== poLines.length)
      throw AppError.badRequest('WMS_DUP_PO_LINE', 'Each PO line may appear once per receipt');
    const plain = lines.filter((l) => !l.poLineId && l.skuId).map((l) => l.skuId);
    if (new Set(plain).size !== plain.length)
      throw AppError.badRequest('WMS_DUP_SKU', 'Each SKU may appear once per receipt (without a PO line)');

    return this.db.tx(async () => {
      const quarantineBin = await this.stock.systemBin(loc.id, 'quarantine');
      const damagedBin = await this.stock.systemBin(loc.id, 'damaged');
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('wms.receipt_seq')::text AS n`);
      const r = await insertRow<ReceiptRow>(this.db, 'wms.inbound_receipt', {
        receiptNo: `GRN-${seq!.n.padStart(6, '0')}`,
        locationId: loc.id,
        sourceType: v.sourceType,
        sourceId: v.sourceId,
        sourceRef: v.sourceRef,
        inTransitLocationId: v.inTransitLocationId,
        quarantineBinId: quarantineBin,
        damagedBinId: damagedBin,
        expectedCartons: v.expectedCartons,
        note: v.note,
      });
      let n = 0;
      const inserted: ReceiptLineRow[] = [];
      for (const l of lines)
        inserted.push(
          await insertRow<ReceiptLineRow>(this.db, 'wms.inbound_receipt_line', {
            receiptId: r.id,
            lineNo: ++n,
            ...l,
            binId: quarantineBin,
          }),
        );
      await this.audit.record({
        action: 'create',
        subjectType: RECEIPT_SUBJECT,
        subjectId: r.id,
        after: { ...r, lines },
      });
      await this.tpl.sendAsn({
        receiptId: r.id,
        receiptNo: r.receipt_no,
        locationId: loc.id,
        sourceType: r.source_type,
        sourceId: r.source_id,
        lines: inserted.map((l) => ({
          lineId: l.id,
          skuId: l.sku_id,
          materialId: l.material_id,
          qtyExpected: l.qty_expected,
        })),
      });
      return this.get(r.id);
    });
  }

  private async move(r: ReceiptRow, action: Action, extra: Record<string, unknown> = {}) {
    const t = ReceiptMachine.transition(r.status, action);
    if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
    const row = await updateRow<ReceiptRow>(this.db, 'wms.inbound_receipt', r.id, {
      status: t.value,
      ...extra,
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: RECEIPT_SUBJECT,
      subjectId: r.id,
      before: { status: r.status },
      after: { status: t.value, action },
    });
    return row;
  }

  /**
   * Handheld scan of a carton / units (spec §4.9 (b)). The barcode resolves to a SKU; units of an item not on the
   * receipt open a new line with nothing expected (they will show as excess).
   */
  async scan(id: string, v: z.infer<typeof S.ScanIn>) {
    return this.db.tx(async () => {
      const r = await lockRow<ReceiptRow>(this.db, 'wms.inbound_receipt', id, 'Receipt');
      await this.assertAt('wms.receipt.scan', r.location_id);
      if (r.status !== 'open' && r.status !== 'receiving')
        throw AppError.conflict('WMS_RECEIPT_CLOSED', `Receipt is ${r.status}`);
      const qty = D(v.qty);
      if (!qty.gt(0)) throw AppError.rule('WMS_QTY_POSITIVE', 'Quantity must be positive');
      const skuId = v.skuId ?? (v.barcode && !v.materialId ? await this.stock.skuByBarcode(v.barcode) : null);
      const materialId = skuId ? null : (v.materialId ?? null);
      const candidates = await this.db.query<ReceiptLineRow>(
        `SELECT * FROM wms.inbound_receipt_line WHERE receipt_id = $1 AND ${skuId ? 'sku_id' : 'material_id'} = $2
         ORDER BY line_no FOR UPDATE`,
        [id, skuId ?? materialId],
      );
      // Fill lines in order: the first one still short takes the units, the last one takes any excess.
      let line = candidates.find((l) => D(l.qty_received).lt(l.qty_expected)) ?? candidates.at(-1);
      if (!line) {
        const max = await this.db.one<{ n: number }>(
          `SELECT coalesce(max(line_no), 0)::int AS n FROM wms.inbound_receipt_line WHERE receipt_id = $1`,
          [id],
        );
        line = await insertRow<ReceiptLineRow>(this.db, 'wms.inbound_receipt_line', {
          receiptId: id,
          lineNo: max!.n + 1,
          skuId,
          materialId,
          qtyExpected: '0',
          binId: r.quarantine_bin_id,
        });
      }
      await updateRow(this.db, 'wms.inbound_receipt_line', line.id, {
        qtyReceived: D(line.qty_received).add(qty).toFixed(3),
        qtyDamaged: v.damaged ? D(line.qty_damaged).add(qty).toFixed(3) : undefined,
      });
      await insertRow(
        this.db,
        'wms.receipt_scan',
        {
          receiptId: id,
          receiptLineId: line.id,
          barcode: v.barcode,
          cartonNo: v.cartonNo,
          qty: qty.toFixed(3),
          damaged: v.damaged,
          scannedBy: RequestContext.userId(),
        },
        { standard: false },
      );
      if (r.status === 'open') await this.move(r, 'scan');
      return this.get(id);
    });
  }

  /**
   * Complete the receipt (spec §6.4): post stock (− in transit, + quarantine / damaged), record received quantities on
   * the PO lines, and raise a discrepancy + CTL exception for every short, damaged or excess line. Closing with
   * variances needs the supervisor permission (§4.9 (f)).
   */
  async complete(id: string, v: z.infer<typeof S.CompleteIn>) {
    return this.db.tx(async () => {
      const r = await lockRow<ReceiptRow>(this.db, 'wms.inbound_receipt', id, 'Receipt');
      const loc = await this.assertAt('wms.receipt.complete', r.location_id);
      const lines = await this.db.query<ReceiptLineRow>(
        `SELECT * FROM wms.inbound_receipt_line WHERE receipt_id = $1 ORDER BY line_no FOR UPDATE`,
        [id],
      );
      const variance = lines.some(
        (l) => D(l.qty_short).gt(0) || D(l.qty_excess).gt(0) || D(l.qty_damaged).gt(0),
      );
      if (variance)
        await this.access.assert('wms.receipt.close_variance', {
          legalEntityId: loc.legalEntityId,
          locationId: loc.id,
        });
      for (const p of v.photos)
        if (p.lineId && !lines.some((l) => l.id === p.lineId))
          throw AppError.badRequest('WMS_PHOTO_LINE', 'A photo refers to a line that is not on this receipt');
      await this.move(r, variance ? 'complete_with_variance' : 'complete', {
        completedBy: RequestContext.userId(),
        completedAt: new Date(),
        note: v.note,
      });

      // 1. Stock (one atomic INV posting).
      const mt = MOVEMENT_FOR[r.source_type];
      const moves: MovementInput[] = [];
      for (const l of lines) {
        const received = D(l.qty_received);
        if (!received.gt(0)) continue;
        const damaged = D(l.qty_damaged);
        const good = received.sub(damaged);
        const item = { skuId: l.sku_id, materialId: l.material_id };
        const base = {
          movementType: mt,
          sourceType: RECEIPT_SUBJECT,
          sourceId: id,
          sourceLineId: l.id,
          ...item,
        };
        const fromTransit = r.in_transit_location_id
          ? Decimal.min(received, D(l.qty_expected))
          : Decimal.ZERO;
        if (fromTransit.gt(0))
          moves.push({
            ...base,
            locationId: r.in_transit_location_id!,
            stockStatus: 'in_transit',
            ownerLegalEntityId: loc.legalEntityId,
            qty: fromTransit.neg(),
          });
        // Goods from transit keep their cost (average); goods entering the ledger here carry the line's unit cost.
        const unitCost = r.in_transit_location_id ? null : l.unit_cost;
        if (good.gt(0))
          moves.push({
            ...base,
            locationId: loc.id,
            binId: l.bin_id ?? r.quarantine_bin_id,
            stockStatus: 'quarantine',
            qty: good,
            unitCost,
          });
        if (damaged.gt(0))
          moves.push({
            ...base,
            locationId: loc.id,
            binId: r.damaged_bin_id,
            stockStatus: 'damaged',
            qty: damaged,
            unitCost,
          });
      }
      await this.stock.postMovements(moves);

      // 2. PO received quantities (SRC caps at shipped; excess beyond shipped stays a WMS discrepancy) [ASM].
      for (const l of lines) {
        if (!l.po_line_id || !D(l.qty_received).gt(0)) continue;
        const pl = await this.pos.line(l.po_line_id);
        const room = D(pl.qtyShipped as string).sub(pl.qtyReceived as string);
        const qty = Decimal.min(D(l.qty_received), room);
        if (qty.gt(0))
          await this.pos.recordReceived(l.po_line_id, qty.toFixed(3), { type: RECEIPT_SUBJECT, id });
      }

      // 3. Discrepancies with photos and an open CTL exception each (AC-21).
      const codes = new Map(
        (await this.stock.skuInfo(lines.flatMap((l) => (l.sku_id ? [l.sku_id] : [])))).map((s) => [
          s.id,
          s.skuCode,
        ]),
      );
      for (const l of lines) {
        const kinds: [DiscrepancyRow['discrepancy_type'], Decimal][] = [
          ['short', D(l.qty_short)],
          ['damaged', D(l.qty_damaged)],
          ['excess', D(l.qty_excess)],
        ];
        for (const [type, qty] of kinds) {
          if (!qty.gt(0)) continue;
          const seq = await this.db.one<{ n: string }>(`SELECT nextval('wms.discrepancy_seq')::text AS n`);
          const d = await insertRow<DiscrepancyRow>(this.db, 'wms.receipt_discrepancy', {
            discrepancyNo: `DSC-${seq!.n.padStart(6, '0')}`,
            receiptId: id,
            receiptLineId: l.id,
            discrepancyType: type,
            qty: qty.toFixed(3),
          });
          const item = l.sku_id ? (codes.get(l.sku_id) ?? l.sku_id) : (l.material_id ?? '');
          const ex = await this.exceptions.raise({
            exceptionType: 'stock_difference',
            sourceType: DISCREPANCY_SUBJECT,
            sourceId: d.id,
            title: `Receipt ${r.receipt_no}: ${type} ${qty.toString()} of ${item}`,
            locationId: loc.id,
            legalEntityId: loc.legalEntityId,
            data: {
              receiptId: id,
              receiptNo: r.receipt_no,
              discrepancyNo: d.discrepancy_no,
              discrepancyType: type,
              qty: qty.toString(),
              poLineId: l.po_line_id,
              sourceType: r.source_type,
              sourceId: r.source_id,
            },
          });
          await updateRow(this.db, 'wms.receipt_discrepancy', d.id, { exceptionId: ex.id });
          for (const p of v.photos.filter((x) => !x.lineId || x.lineId === l.id))
            await this.files.attach({
              fileId: p.fileId,
              subjectType: DISCREPANCY_SUBJECT,
              subjectId: d.id,
              purpose: type === 'damaged' ? 'damage_photo' : 'inspection_photo',
              caption: p.caption,
              sortOrder: 0,
            });
          await this.outbox.publish('wms.discrepancy.raised', DISCREPANCY_SUBJECT, d.id, {
            discrepancyNo: d.discrepancy_no,
            receiptId: id,
            receiptNo: r.receipt_no,
            sourceType: r.source_type,
            sourceId: r.source_id,
            poLineId: l.po_line_id,
            skuId: l.sku_id,
            materialId: l.material_id,
            type,
            qty: qty.toString(),
            exceptionId: ex.id,
          });
        }
      }

      await this.outbox.publish('wms.receipt.completed', RECEIPT_SUBJECT, id, {
        receiptNo: r.receipt_no,
        locationId: loc.id,
        legalEntityId: loc.legalEntityId,
        sourceType: r.source_type,
        sourceId: r.source_id,
        withVariance: variance,
        lines: lines.map((l) => ({
          lineId: l.id,
          poLineId: l.po_line_id,
          skuId: l.sku_id,
          materialId: l.material_id,
          qtyExpected: l.qty_expected,
          qtyReceived: l.qty_received,
          qtyDamaged: l.qty_damaged,
        })),
      });
      return this.get(id);
    });
  }

  // =====================================================================================================
  // receipt check (QA) → putaway tasks
  // =====================================================================================================
  /**
   * Receipt check outcome (spec §6.4 "QA → INV qc_release / qc_reject"): rejected units move quarantine → damaged now;
   * the rest become putaway tasks, and are released to `available` as they are put away into pick / reserve bins.
   * [ASM] QA is not built, so WMS exposes this step; QA will call it when its receipt inspection passes.
   */
  async release(id: string, v: z.infer<typeof S.ReleaseIn>) {
    return this.db.tx(async () => {
      const r = await lockRow<ReceiptRow>(this.db, 'wms.inbound_receipt', id, 'Receipt');
      await this.assertAt('wms.receipt.release', r.location_id);
      if (r.status !== 'completed' && r.status !== 'completed_with_variance')
        throw AppError.conflict('WMS_RECEIPT_NOT_COMPLETED', 'Complete the receipt before the receipt check');
      if (r.inspection_status === 'released')
        throw AppError.conflict('WMS_RECEIPT_RELEASED', 'The receipt check was already recorded');
      const lines = await this.db.query<ReceiptLineRow>(
        `SELECT * FROM wms.inbound_receipt_line WHERE receipt_id = $1 ORDER BY line_no FOR UPDATE`,
        [id],
      );
      const rejected = new Map(v.lines.map((l) => [l.lineId, D(l.qtyRejected)]));
      for (const k of rejected.keys())
        if (!lines.some((l) => l.id === k)) throw AppError.notFound('Receipt line', k);
      const suggested = v.suggestedBinId
        ? (await this.stock.bin(r.location_id, { binId: v.suggestedBinId })).id
        : await this.stock.defaultBin(r.location_id);
      for (const l of lines) {
        const good = D(l.qty_received).sub(l.qty_damaged);
        const rej = rejected.get(l.id) ?? Decimal.ZERO;
        if (rej.gt(good))
          throw AppError.rule('WMS_REJECT_EXCEEDS', 'Cannot reject more than the good quantity received', {
            lineId: l.id,
          });
        const rel = good.sub(rej);
        if (rej.gt(0))
          await this.stock.changeStatus({
            skuId: l.sku_id,
            materialId: l.material_id,
            locationId: r.location_id,
            binId: l.bin_id ?? r.quarantine_bin_id,
            toBinId: r.damaged_bin_id,
            fromStatus: 'quarantine',
            toStatus: 'damaged',
            qty: rej,
            movementType: 'qc_reject',
            sourceType: RECEIPT_SUBJECT,
            sourceId: id,
            sourceLineId: l.id,
          });
        if (rel.gt(0))
          await this.binWork.createTask({
            locationId: r.location_id,
            receiptLineId: l.id,
            skuId: l.sku_id,
            materialId: l.material_id,
            fromBinId: l.bin_id ?? r.quarantine_bin_id,
            fromStatus: 'quarantine',
            suggestedBinId: suggested,
            qty: rel.toFixed(3),
          });
        await updateRow(this.db, 'wms.inbound_receipt_line', l.id, {
          qtyReleased: rel.toFixed(3),
          qtyRejected: rej.toFixed(3),
        });
      }
      await updateRow(this.db, 'wms.inbound_receipt', id, {
        inspectionStatus: 'released',
        releasedBy: RequestContext.userId(),
        releasedAt: new Date(),
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: RECEIPT_SUBJECT,
        subjectId: id,
        after: { inspectionStatus: 'released', rejected: v.lines },
      });
      return this.get(id);
    });
  }

  // =====================================================================================================
  // discrepancies
  // =====================================================================================================
  async discrepancies(q: z.infer<typeof S.DiscrepancyListQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('wms.receipt.view'), null, 'r.location_id', p)];
    if (q.status) where.push(`d.status = $${p.push(q.status)}`);
    if (q.receiptId) where.push(`d.receipt_id = $${p.push(q.receiptId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT d.*, r.receipt_no, r.location_id, l.sku_id, l.material_id, l.po_line_id
         FROM wms.receipt_discrepancy d JOIN wms.inbound_receipt r ON r.id = d.receipt_id
         JOIN wms.inbound_receipt_line l ON l.id = d.receipt_line_id
         WHERE ${where.join(' AND ')} ORDER BY d.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  private async discrepancyWithReceipt(id: string, lock = false) {
    const d = await this.db.one<DiscrepancyRow & { location_id: string }>(
      `SELECT d.*, r.location_id FROM wms.receipt_discrepancy d JOIN wms.inbound_receipt r ON r.id = d.receipt_id
       WHERE d.id = $1 ${lock ? 'FOR UPDATE OF d' : ''}`,
      [id],
    );
    if (!d) throw AppError.notFound('Discrepancy', id);
    return d;
  }

  async getDiscrepancy(id: string) {
    const d = await this.discrepancyWithReceipt(id);
    await this.assertAt('wms.receipt.view', d.location_id);
    return { ...toApi(d), photos: await this.files.attachments(DISCREPANCY_SUBJECT, id) };
  }

  async addPhoto(id: string, v: z.infer<typeof S.AttachPhotoIn>) {
    const d = await this.discrepancyWithReceipt(id);
    await this.assertAt('wms.receipt.scan', d.location_id);
    await this.files.attach({
      fileId: v.fileId,
      subjectType: DISCREPANCY_SUBJECT,
      subjectId: id,
      purpose: d.discrepancy_type === 'damaged' ? 'damage_photo' : 'inspection_photo',
      caption: v.caption,
      sortOrder: 0,
    });
    return this.getDiscrepancy(id);
  }

  /** A discrepancy closes only with a resolution, which also resolves its CTL exception (§4.6, AC-21). */
  async resolveDiscrepancy(id: string, v: z.infer<typeof S.ResolveDiscrepancyIn>) {
    return this.db.tx(async () => {
      const d = await this.discrepancyWithReceipt(id, true);
      await this.assertAt('wms.discrepancy.resolve', d.location_id);
      if (d.status !== 'open')
        throw AppError.conflict('WMS_DISCREPANCY_RESOLVED', 'Discrepancy is already resolved');
      await this.exceptions.resolveForSource(
        'stock_difference',
        DISCREPANCY_SUBJECT,
        id,
        v.reasonCode,
        v.note,
      );
      await this.markResolved(d.id, v.reasonCode, v.note);
      return this.getDiscrepancy(id);
    });
  }

  private async markResolved(id: string, reasonCode: string, note: string) {
    await updateRow(this.db, 'wms.receipt_discrepancy', id, {
      status: 'resolved',
      resolutionReasonCode: reasonCode,
      resolutionNote: note,
      resolvedBy: RequestContext.userId(),
      resolvedAt: new Date(),
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: DISCREPANCY_SUBJECT,
      subjectId: id,
      after: { status: 'resolved', reasonCode, note },
    });
  }

  /** Subscriber: the exception owner resolved the exception in CTL, so the discrepancy follows. */
  async onExceptionResolved(exceptionId: string, reasonCode: string) {
    const d = await this.db.one<DiscrepancyRow>(
      `SELECT * FROM wms.receipt_discrepancy WHERE exception_id = $1 AND status = 'open' FOR UPDATE`,
      [exceptionId],
    );
    if (d) await this.markResolved(d.id, reasonCode, 'Resolved through the CTL exception');
  }
}
