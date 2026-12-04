import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ExceptionService } from '../ctl/index.js';
import type * as S from './lgx.schemas.js';
import {
  type DiscrepancyAction,
  discrepancyLifecycle,
  type DiscrepancyStatus,
  OPEN_DISCREPANCY,
} from './lgx.rules.js';
import { lockShipment, type ShipmentRow, transition } from './shipment-state.js';

export const DISCREPANCY = 'lgx.discrepancy';

interface DiscrepancyRow {
  id: string;
  shipment_id: string;
  shipment_line_id: string;
  discrepancy_type: 'short' | 'damaged' | 'excess';
  qty: number;
  status: DiscrepancyStatus;
  source_type: string | null;
  source_id: string | null;
  exception_id: string | null;
}

/** WMS raises its own receipt discrepancy and exception; LGX links to it instead of raising a second one. */
export const WMS_DISCREPANCY = 'wms.receipt_discrepancy';

/** CTL resolution reason per outcome (seeded in 0005). */
const RESOLUTION_REASON: Record<string, string> = {
  settled: 'FIXED',
  written_off: 'WRITTEN_OFF',
  supplier_credit: 'SUPPLIER',
};

/**
 * Receipt discrepancies and carrier claims (spec §4.7 "Discrepancies", DQ 5.8). Shipped vs received differences per
 * line (short, damaged, excess) with photos; a carrier claim (claim number, amount); kept visible (open
 * `stock_difference` exception) until resolved by a settled claim, an approved write-off or a supplier credit.
 */
@Injectable()
export class DiscrepancyService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
  ) {}

  async list(q: z.infer<typeof S.DiscrepancyListQuery>) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.status === 'active') where.push(`d.status IN ('open','claimed')`);
    else if (q.status) {
      params.push(q.status);
      where.push(`d.status = $${params.length}`);
    }
    if (q.shipmentId) {
      params.push(q.shipmentId);
      where.push(`d.shipment_id = $${params.length}`);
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
        `SELECT d.*, s.shipment_no, l.sku_id, l.po_line_id, l.qty_shipped FROM lgx.discrepancy d
         JOIN lgx.shipment s ON s.id = d.shipment_id JOIN lgx.shipment_line l ON l.id = d.shipment_line_id
         WHERE ${where.join(' AND ')} ORDER BY d.created_at DESC, d.id DESC LIMIT $${params.length}`,
        params,
      ),
    );
  }

  async get(id: string) {
    const d = await this.db.one<DiscrepancyRow>(`SELECT * FROM lgx.discrepancy WHERE id = $1`, [id]);
    if (!d) throw AppError.notFound('Discrepancy', id);
    const s = await this.db.one<{ importer_legal_entity_id: string }>(
      `SELECT importer_legal_entity_id FROM lgx.shipment WHERE id = $1`,
      [d.shipment_id],
    );
    await this.access.assert('lgx.shipment.view', { legalEntityId: s!.importer_legal_entity_id });
    return {
      ...toApi(d),
      photos: await this.files.attachments(DISCREPANCY, id),
      allowedActions: discrepancyLifecycle.allowedActions(d.status),
    };
  }

  /**
   * Raise a discrepancy (manual entry, a receipt reported to LGX, or a WMS receipt discrepancy). Raises a
   * `stock_difference` exception so it stays visible until resolved, or links the exception WMS already raised, and
   * publishes `lgx.discrepancy.raised`. Idempotent per (line, type, source).
   */
  async raise(
    s: ShipmentRow,
    v: {
      shipmentLineId: string;
      discrepancyType: 'short' | 'damaged' | 'excess';
      qty: number;
      note?: string;
    },
    source?: { type: string; id: string },
    linkedExceptionId?: string | null,
  ) {
    return this.db.tx(async () => {
      const line = await this.db.one<{ id: string; sku_id: string; po_line_id: string }>(
        `SELECT id, sku_id, po_line_id FROM lgx.shipment_line WHERE id = $1 AND shipment_id = $2`,
        [v.shipmentLineId, s.id],
      );
      if (!line) throw AppError.notFound('Shipment line', v.shipmentLineId);
      if (source) {
        const dup = await this.db.one<DiscrepancyRow>(
          `SELECT * FROM lgx.discrepancy WHERE shipment_line_id = $1 AND discrepancy_type = $2 AND source_type = $3 AND source_id = $4`,
          [line.id, v.discrepancyType, source.type, source.id],
        );
        if (dup) return toApi(dup);
      }
      const row = await insertRow<DiscrepancyRow>(this.db, 'lgx.discrepancy', {
        shipmentId: s.id,
        shipmentLineId: line.id,
        discrepancyType: v.discrepancyType,
        qty: v.qty,
        sourceType: source?.type ?? null,
        sourceId: source?.id ?? null,
        note: v.note ?? null,
      });
      const exceptionId =
        linkedExceptionId ??
        (
          await this.exceptions.raise({
            exceptionType: 'stock_difference',
            sourceType: DISCREPANCY,
            sourceId: row.id,
            title: `Shipment ${s.shipment_no}: ${v.discrepancyType} ${v.qty} unit(s)`,
            locationId: s.destination_location_id,
            legalEntityId: s.importer_legal_entity_id,
            data: { shipmentId: s.id, shipmentLineId: line.id, skuId: line.sku_id, qty: v.qty },
          })
        ).id;
      const out = await updateRow<DiscrepancyRow>(this.db, 'lgx.discrepancy', row.id, { exceptionId });
      await this.audit.record({ action: 'create', subjectType: DISCREPANCY, subjectId: row.id, after: out });
      await this.outbox.publish('lgx.discrepancy.raised', DISCREPANCY, row.id, {
        discrepancyId: row.id,
        shipmentId: s.id,
        shipmentNo: s.shipment_no,
        shipmentLineId: line.id,
        poLineId: line.po_line_id,
        skuId: line.sku_id,
        type: v.discrepancyType,
        qty: v.qty,
        exceptionId,
      });
      return toApi(out);
    });
  }

  async create(shipmentId: string, v: z.infer<typeof S.DiscrepancyIn>) {
    return this.db.tx(async () => {
      const s = await lockShipment(this.db, shipmentId);
      await this.access.assert('lgx.discrepancy.manage', { legalEntityId: s.importer_legal_entity_id });
      if (!['arrived', 'customs_cleared', 'received', 'costed'].includes(s.status))
        throw AppError.rule(
          'LGX_DISCREPANCY_STATUS',
          `Discrepancies are recorded on arrival or receipt, not ${s.status}`,
        );
      const r = await this.raise(s, v);
      return this.get(r.id as string);
    });
  }

  async addPhoto(id: string, v: z.infer<typeof S.PhotoIn>) {
    return this.db.tx(async () => {
      const d = await this.lockForWrite(id, 'lgx.discrepancy.manage');
      await this.files.attach({
        fileId: v.fileId,
        subjectType: DISCREPANCY,
        subjectId: d.id,
        purpose: 'damage_photo',
        caption: v.caption,
        sortOrder: 0,
      });
      return this.get(id);
    });
  }

  async claim(id: string, v: z.infer<typeof S.ClaimIn>) {
    return this.db.tx(async () => {
      const d = await this.lockForWrite(id, 'lgx.discrepancy.manage');
      await this.move(d, 'claim', {
        carrierClaimNo: v.carrierClaimNo,
        claimAmount: v.claimAmount,
        claimCurrency: v.claimCurrency,
        note: v.note,
      });
      return this.get(id);
    });
  }

  async settle(id: string, v: z.infer<typeof S.SettleIn>) {
    return this.resolve(id, 'settle', 'lgx.discrepancy.manage', v.note, { settledAmount: v.settledAmount });
  }

  /** Write-off needs the Finance Controller's permission: that decision is the approval (§4.7 (c)). */
  async writeOff(id: string, note: string) {
    return this.resolve(id, 'write_off', 'lgx.discrepancy.write_off', note);
  }

  async supplierCredit(id: string, note: string) {
    return this.resolve(id, 'supplier_credit', 'lgx.discrepancy.manage', note);
  }

  private async resolve(
    id: string,
    action: DiscrepancyAction,
    perm: string,
    note: string,
    extra: Record<string, unknown> = {},
  ) {
    return this.db.tx(async () => {
      const d = await this.lockForWrite(id, perm);
      const row = await this.move(d, action, {
        ...extra,
        resolutionNote: note,
        resolvedBy: RequestContext.userId(),
        resolvedAt: new Date(),
      });
      // The exception is LGX's own, or the one WMS raised for its receipt discrepancy (WMS closes its record on it).
      const wms = d.source_type === WMS_DISCREPANCY && d.source_id;
      await this.exceptions.resolveForSource(
        'stock_difference',
        wms ? WMS_DISCREPANCY : DISCREPANCY,
        wms ? d.source_id! : d.id,
        RESOLUTION_REASON[row.status] ?? 'FIXED',
        note,
      );
      await this.closeIfResolved(d.shipment_id);
      return this.get(id);
    });
  }

  async openCount(shipmentId: string): Promise<number> {
    const r = await this.db.one<{ n: string }>(
      `SELECT count(*) AS n FROM lgx.discrepancy WHERE shipment_id = $1 AND status = ANY($2)`,
      [shipmentId, OPEN_DISCREPANCY],
    );
    return Number(r?.n ?? 0);
  }

  /** costed -> closed once every discrepancy is resolved (§5.11.1). */
  async closeIfResolved(shipmentId: string) {
    const s = await lockShipment(this.db, shipmentId);
    if (s.status !== 'costed' || (await this.openCount(shipmentId)) > 0) return s;
    return transition(this.db, this.audit, s, 'close', { closedAt: new Date() });
  }

  private async lockForWrite(id: string, perm: string) {
    const d = await lockRow<DiscrepancyRow>(this.db, 'lgx.discrepancy', id, 'Discrepancy');
    const s = await this.db.one<{ importer_legal_entity_id: string }>(
      `SELECT importer_legal_entity_id FROM lgx.shipment WHERE id = $1`,
      [d.shipment_id],
    );
    await this.access.assert(perm, { legalEntityId: s!.importer_legal_entity_id });
    return d;
  }

  private async move(d: DiscrepancyRow, action: DiscrepancyAction, extra: Record<string, unknown>) {
    const r = discrepancyLifecycle.transition(d.status, action);
    if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
    const row = await updateRow<DiscrepancyRow>(this.db, 'lgx.discrepancy', d.id, {
      status: r.value,
      ...extra,
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: DISCREPANCY,
      subjectId: d.id,
      before: { status: d.status },
      after: { status: r.value, action, ...extra },
    });
    return row;
  }
}
