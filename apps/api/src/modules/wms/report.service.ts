import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { Db } from '../../platform/db/db.js';
import { toApiAll } from '../../platform/db/sql.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { StockService } from '../inv/index.js';
import type * as S from './wms.schemas.js';

/** WMS reports (spec §4.9 (e)): receiving backlog, pick productivity, dispatch manifest, bin occupancy. */
@Injectable()
export class WmsReportService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(StockService) private readonly stock: StockService,
  ) {}

  private async assert(locationId: string) {
    const loc = await this.org.location(locationId);
    await this.access.assert('wms.report.view', { legalEntityId: loc.legalEntityId, locationId });
  }

  private range(q: z.infer<typeof S.ReportQuery>) {
    // Business dates are IST (the queries compare IST dates), so the defaults must be IST too.
    const ist = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const to = q.to ?? ist(Date.now());
    const from = q.from ?? ist(Date.now() - 30 * 86400_000);
    return { from, to };
  }

  /** Receipts not yet completed, completed receipts awaiting the receipt check, and open putaway. */
  async receivingBacklog(q: z.infer<typeof S.ReportQuery>) {
    await this.assert(q.locationId);
    const receipts = await this.db.query(
      `SELECT r.id, r.receipt_no, r.source_type, r.status, r.inspection_status, r.created_at,
         coalesce(sum(l.qty_expected), 0)::text AS qty_expected, coalesce(sum(l.qty_received), 0)::text AS qty_received
       FROM wms.inbound_receipt r LEFT JOIN wms.inbound_receipt_line l ON l.receipt_id = r.id
       WHERE r.location_id = $1 AND (r.status IN ('open','receiving') OR r.inspection_status = 'pending')
       GROUP BY r.id ORDER BY r.created_at`,
      [q.locationId],
    );
    const putaway = await this.db.one<{ tasks: number; qty: string }>(
      `SELECT count(*)::int AS tasks, coalesce(sum(qty - qty_put_away), 0)::text AS qty FROM wms.putaway_task
       WHERE location_id = $1 AND status = 'open'`,
      [q.locationId],
    );
    const discrepancies = await this.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM wms.receipt_discrepancy d JOIN wms.inbound_receipt r ON r.id = d.receipt_id
       WHERE r.location_id = $1 AND d.status = 'open'`,
      [q.locationId],
    );
    return {
      receipts: toApiAll(receipts),
      openPutawayTasks: putaway!.tasks,
      openPutawayQty: putaway!.qty,
      openDiscrepancies: discrepancies!.n,
    };
  }

  /** Tasks and units picked per picker per day. */
  async pickProductivity(q: z.infer<typeof S.ReportQuery>) {
    await this.assert(q.locationId);
    const { from, to } = this.range(q);
    return toApiAll(
      await this.db.query(
        `SELECT t.picked_by AS user_id, (t.picked_at AT TIME ZONE 'Asia/Kolkata')::date::text AS day,
           count(*)::int AS tasks, sum(t.qty_picked)::int AS units
         FROM wms.pick_task t JOIN wms.pick_list pl ON pl.id = t.pick_list_id
         WHERE pl.location_id = $1 AND t.picked_at IS NOT NULL
           AND (t.picked_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date
         GROUP BY 1, 2 ORDER BY 2, 1`,
        [q.locationId, from, to],
      ),
    );
  }

  /** Dispatched packages by day and courier (the handover manifest view). */
  async dispatchManifest(q: z.infer<typeof S.ReportQuery>) {
    await this.assert(q.locationId);
    const { from, to } = this.range(q);
    return toApiAll(
      await this.db.query(
        `SELECT k.package_no, k.package_type, k.courier_code, k.courier_awb, k.transfer_order_id, k.fulfilment_id,
           k.weight_kg, k.dispatched_at, m.manifest_no
         FROM wms.package k LEFT JOIN wms.manifest m ON m.id = k.manifest_id
         WHERE k.location_id = $1 AND k.status = 'dispatched'
           AND (k.dispatched_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date
         ORDER BY k.dispatched_at`,
        [q.locationId, from, to],
      ),
    );
  }

  /** Units and SKUs per bin (from INV balances), including empty bins. */
  async binOccupancy(q: z.infer<typeof S.ReportQuery>) {
    await this.assert(q.locationId);
    const bins = (await this.stock.listBins(q.locationId)) as {
      id: string;
      code: string;
      binType: string;
      status: string;
    }[];
    const balances = (await this.stock.balances({ locationId: q.locationId, limit: 2000 })) as {
      binId: string;
      skuId: string | null;
      materialId: string | null;
      qtyOnHand: string;
    }[];
    return bins.map((b) => {
      const rows = balances.filter((r) => r.binId === b.id);
      return {
        binId: b.id,
        code: b.code,
        binType: b.binType,
        status: b.status,
        items: new Set(rows.map((r) => r.skuId ?? r.materialId)).size,
        qtyOnHand: Decimal.sum(rows.map((r) => r.qtyOnHand)).toString(),
        occupied: rows.length > 0,
      };
    });
  }
}
