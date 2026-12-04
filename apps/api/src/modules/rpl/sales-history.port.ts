import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { Db } from '../../platform/db/db.js';
import { StyleService } from '../pim/index.js';

export const SALES_HISTORY_PORT = Symbol('SALES_HISTORY_PORT');

export interface SaleRecord {
  locationId: string;
  skuId: string;
  /** YYYY-MM-DD. */
  businessDate: string;
  /** Net units; returns are negative. */
  qty: number;
  sourceType: string;
  /** Unique per source document line (re-delivery of the same event is ignored). */
  sourceRef: string;
}

export interface SalesWindow {
  /** Units sold per `${locationId}:${skuId}`. */
  bySku: Map<string, number>;
  /** Units sold per `${locationId}:${styleId}`. */
  byStyle: Map<string, number>;
}

/**
 * Sales velocity for best-seller ranking (DQ 9.2). POS and OMS are not built yet: they feed this port through their
 * events (`pos.sale.completed`, `om.fulfilment.shipped`, `rtn.return.completed`), and history can be imported. A later
 * implementation may read INV sale movements instead (§3 note 3) without changing RPL.
 */
export interface SalesHistoryPort {
  record(rows: SaleRecord[]): Promise<number>;
  window(v: {
    locationIds: string[];
    skuIds: string[];
    styleIds: string[];
    from: string;
    to: string;
  }): Promise<SalesWindow>;
}

/** Default implementation: RPL's own `rpl.sales_history` table. */
@Injectable()
export class TableSalesHistory implements SalesHistoryPort {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(StyleService) private readonly styles: StyleService,
  ) {}

  async record(rows: SaleRecord[]): Promise<number> {
    if (!rows.length) return 0;
    const info = (await this.styles.skuInfo([...new Set(rows.map((r) => r.skuId))])) as {
      id: string;
      styleId: string;
    }[];
    const styleOf = new Map(info.map((i) => [i.id, i.styleId]));
    let n = 0;
    return this.db.tx(async () => {
      for (const r of rows) {
        if (!styleOf.has(r.skuId)) continue;
        const res = await this.db.query(
          `INSERT INTO rpl.sales_history (id, location_id, sku_id, style_id, business_date, qty, source_type, source_ref)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (source_type, source_ref, location_id, sku_id) DO NOTHING RETURNING id`,
          [
            uuidv7(),
            r.locationId,
            r.skuId,
            styleOf.get(r.skuId),
            r.businessDate,
            r.qty,
            r.sourceType,
            r.sourceRef,
          ],
        );
        n += res.length;
      }
      return n;
    });
  }

  async window(v: {
    locationIds: string[];
    skuIds: string[];
    styleIds: string[];
    from: string;
    to: string;
  }): Promise<SalesWindow> {
    const bySku = new Map<string, number>();
    const byStyle = new Map<string, number>();
    if (!v.locationIds.length) return { bySku, byStyle };
    const skus = await this.db.query<{ location_id: string; sku_id: string; qty: string }>(
      `SELECT location_id, sku_id, sum(qty)::text AS qty FROM rpl.sales_history
       WHERE location_id = ANY($1::uuid[]) AND sku_id = ANY($2::uuid[]) AND business_date BETWEEN $3 AND $4
       GROUP BY location_id, sku_id`,
      [v.locationIds, v.skuIds, v.from, v.to],
    );
    for (const r of skus) bySku.set(`${r.location_id}:${r.sku_id}`, Number(r.qty));
    const styles = await this.db.query<{ location_id: string; style_id: string; qty: string }>(
      `SELECT location_id, style_id, sum(qty)::text AS qty FROM rpl.sales_history
       WHERE location_id = ANY($1::uuid[]) AND style_id = ANY($2::uuid[]) AND business_date BETWEEN $3 AND $4
       GROUP BY location_id, style_id`,
      [v.locationIds, v.styleIds, v.from, v.to],
    );
    for (const r of styles) byStyle.set(`${r.location_id}:${r.style_id}`, Number(r.qty));
    return { bySku, byStyle };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Map a POS / OMS / RTN event payload to sale records. The producers are not built yet, so the shape is an assumption
 * [ASM]: `{ locationId | storeLocationId | fulfilmentLocationId, businessDate?, lines: [{ id?, skuId, qty }] }`.
 * Events that do not match are ignored.
 */
export function salesFromEvent(
  e: {
    id: string;
    eventType: string;
    aggregateId: string;
    payload: Record<string, unknown>;
    occurredAt: string;
  },
  sign: 1 | -1,
): SaleRecord[] {
  const p = e.payload;
  const loc = (p.locationId ?? p.storeLocationId ?? p.fulfilmentLocationId) as string | undefined;
  const lines = Array.isArray(p.lines) ? (p.lines as Record<string, unknown>[]) : [];
  if (!loc || !UUID.test(loc) || !lines.length) return [];
  const date =
    typeof p.businessDate === 'string' ? p.businessDate.slice(0, 10) : String(e.occurredAt).slice(0, 10);
  const out = new Map<string, SaleRecord>();
  for (const l of lines) {
    const skuId = l.skuId as string | undefined;
    const qty = Number(l.qty ?? 0);
    if (!skuId || !UUID.test(skuId) || !Number.isFinite(qty) || qty === 0) continue;
    const prev = out.get(skuId);
    if (prev) prev.qty += sign * Math.abs(Math.trunc(qty));
    else
      out.set(skuId, {
        locationId: loc,
        skuId,
        businessDate: date,
        qty: sign * Math.abs(Math.trunc(qty)),
        sourceType: e.eventType,
        sourceRef: e.aggregateId,
      });
  }
  return [...out.values()];
}
