import { uuidv7 } from '@enzi/domain-kernel';
import { Inject, Injectable } from '@nestjs/common';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import type * as S from './ctl.schemas.js';
import { addDays, istDate, monthStart } from './dates.js';
import { type ActiveKpi, KpiService } from './kpi.service.js';

/** Which data a dashboard covers: legal entities (null = all) and stores (null = all). */
export interface DashboardFilter {
  legalEntityIds: string[] | null;
  locationIds: string[] | null;
  /** Store-scoped viewers (§11.3 "V (store)"): store tiles only; online orders and POs are not theirs. */
  storeOnly: boolean;
}

type Tiles = Record<string, unknown>;
export interface Dashboard {
  businessDate: string;
  asOf: string;
  legalEntityIds: string[] | null;
  locationIds: string[] | null;
  storeOnly: boolean;
  tiles: {
    salesByChannel: Tiles;
    stockOuts: Tiles;
    ordersNotShipped: Tiles | null;
    latePos: Tiles | null;
    returnsRate: Tiles;
  };
}

const PERM = 'ctl.dashboard.view';
const num = (v: unknown) => (v === null || v === undefined ? '0' : String(v));

function where(f: DashboardFilter, params: unknown[], opts: { loc?: boolean } = {}): string {
  const parts: string[] = [];
  if (f.legalEntityIds) {
    params.push(f.legalEntityIds);
    parts.push(`v.legal_entity_id = ANY($${params.length}::uuid[])`);
  }
  if (f.locationIds && opts.loc !== false) {
    params.push(f.locationIds);
    parts.push(`v.location_id = ANY($${params.length}::uuid[])`);
  }
  return parts.length ? parts.join(' AND ') : 'TRUE';
}

const kpiRef = (k: ActiveKpi | undefined) =>
  k ? { code: k.code, version: k.version, approved: k.approved, view: k.sqlView } : null;

/**
 * The morning dashboard (spec §4.18, §12.5, UI-01, AC-44): five numbers, each with its KPI definition version and a
 * comparison with the same weekday last week. Reads only rpt views (§7.10). A 06:30 IST snapshot is kept per
 * legal entity and for the group; the live view is computed on request. Viewers see only their scope (§11.3).
 */
@Injectable()
export class DashboardService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(KpiService) private readonly kpis: KpiService,
  ) {}

  async morning(q: S.MorningQuery) {
    const date = q.date ?? addDays(istDate(), -1);
    const { filter, scopeKey } = await this.resolveScope(q);
    let body: Dashboard & { source: string; takenAt?: string };
    const snap =
      !q.live && scopeKey
        ? await this.db.one<{ data: Dashboard; taken_at: Date }>(
            `SELECT data, taken_at FROM ctl.dashboard_snapshot WHERE business_date = $1 AND scope_key = $2`,
            [date, scopeKey],
          )
        : undefined;
    if (snap) body = { ...snap.data, source: 'snapshot', takenAt: snap.taken_at.toISOString() };
    else body = { ...(await this.compute(date, filter)), source: 'live' };
    return { ...body, myExceptions: await this.myExceptions() };
  }

  /** Map the caller's `ctl.dashboard.view` scopes to a filter (global, legal entity or store). */
  private async resolveScope(
    q: S.MorningQuery,
  ): Promise<{ filter: DashboardFilter; scopeKey: string | null }> {
    if (q.locationId) {
      const loc = await this.org.location(q.locationId);
      if (q.legalEntityId && q.legalEntityId !== loc.legalEntityId)
        throw AppError.badRequest('CTL_SCOPE_MISMATCH', 'The store does not belong to that legal entity');
      await this.access.assert(PERM, { legalEntityId: loc.legalEntityId, locationId: loc.id });
      return {
        filter: { legalEntityIds: [loc.legalEntityId], locationIds: [loc.id], storeOnly: true },
        scopeKey: null,
      };
    }
    const sf = await this.access.scopeFilter(PERM);
    if (sf.all) {
      const les = q.legalEntityId ? [q.legalEntityId] : null;
      return {
        filter: { legalEntityIds: les, locationIds: null, storeOnly: false },
        scopeKey: q.legalEntityId ?? 'all',
      };
    }
    if (sf.legalEntityIds.length) {
      if (q.legalEntityId && !sf.legalEntityIds.includes(q.legalEntityId))
        throw AppError.forbidden('FORBIDDEN', `Missing permission ${PERM} for this legal entity`);
      const les = q.legalEntityId ? [q.legalEntityId] : sf.legalEntityIds;
      return {
        filter: { legalEntityIds: les, locationIds: null, storeOnly: false },
        scopeKey: les.length === 1 ? les[0]! : null,
      };
    }
    if (sf.locationIds.length) {
      let locs = sf.locationIds;
      if (q.legalEntityId) {
        const rows = await this.db.query<{ id: string }>(
          `SELECT id FROM org.location WHERE id = ANY($1::uuid[]) AND legal_entity_id = $2`,
          [locs, q.legalEntityId],
        );
        locs = rows.map((r) => r.id);
        if (!locs.length)
          throw AppError.forbidden('FORBIDDEN', `Missing permission ${PERM} for this legal entity`);
      }
      return { filter: { legalEntityIds: null, locationIds: locs, storeOnly: true }, scopeKey: null };
    }
    throw AppError.forbidden('FORBIDDEN', `Missing permission ${PERM}`, { permission: PERM });
  }

  private async myExceptions() {
    const uid = RequestContext.userId();
    if (!uid) return null;
    const r = await this.db.one<{ open: string; overdue: string }>(
      `SELECT count(*)::text AS open, count(*) FILTER (WHERE deadline_at < now())::text AS overdue
       FROM ctl.exception WHERE owner_user_id = $1 AND status IN ('open','acknowledged')`,
      [uid],
    );
    return { open: Number(r?.open ?? 0), overdue: Number(r?.overdue ?? 0) };
  }

  /** Compute the five numbers for a business date. Current-state tiles (stock, orders, POs) are as of now. */
  async compute(date: string, f: DashboardFilter, asOf = new Date()): Promise<Dashboard> {
    const kpi = await this.kpis.active();
    const prevSnap = await this.previousSnapshot(addDays(date, -7), f);
    const [sales, salesPrev, stockOuts, orders, latePos, returns, returnsPrev] = await Promise.all([
      this.sales(date, f),
      this.salesTotal(addDays(date, -7), f),
      this.stockOuts(f),
      f.storeOnly ? null : this.ordersNotShipped(f, asOf, kpi.get('ORDERS_NOT_SHIPPED')),
      f.storeOnly ? null : this.latePos(f, istDate(asOf), kpi.get('LATE_POS')),
      this.returnsRate(date, f, kpi.get('RETURNS_RATE')),
      this.returnsRate(addDays(date, -7), f, kpi.get('RETURNS_RATE')),
    ]);
    const prev = (tile: string) =>
      ((prevSnap?.tiles as Record<string, { value?: unknown } | null> | undefined)?.[tile]?.value ?? null) as
        string | number | null;
    const cmp = (value: unknown) => ({ date: addDays(date, -7), value });
    return {
      businessDate: date,
      asOf: asOf.toISOString(),
      legalEntityIds: f.legalEntityIds,
      locationIds: f.locationIds,
      storeOnly: f.storeOnly,
      tiles: {
        salesByChannel: {
          kpi: kpiRef(kpi.get('SALES_BY_CHANNEL')),
          ...sales,
          vsPlan: null, // no sales plan is held yet ("vs plan if any", §4.18)
          comparison: cmp(salesPrev),
        },
        stockOuts: { kpi: kpiRef(kpi.get('STOCK_OUTS')), ...stockOuts, comparison: cmp(prev('stockOuts')) },
        ordersNotShipped: orders
          ? {
              kpi: kpiRef(kpi.get('ORDERS_NOT_SHIPPED')),
              ...orders,
              comparison: cmp(prev('ordersNotShipped')),
            }
          : null,
        latePos: latePos
          ? { kpi: kpiRef(kpi.get('LATE_POS')), ...latePos, comparison: cmp(prev('latePos')) }
          : null,
        returnsRate: { kpi: kpiRef(kpi.get('RETURNS_RATE')), ...returns, comparison: cmp(returnsPrev.value) },
      },
    };
  }

  private async previousSnapshot(date: string, f: DashboardFilter): Promise<Dashboard | null> {
    if (f.storeOnly || f.locationIds) return null;
    const key =
      f.legalEntityIds === null ? 'all' : f.legalEntityIds.length === 1 ? f.legalEntityIds[0]! : null;
    if (!key) return null;
    const r = await this.db.one<{ data: Dashboard }>(
      `SELECT data FROM ctl.dashboard_snapshot WHERE business_date = $1 AND scope_key = $2`,
      [date, key],
    );
    return r?.data ?? null;
  }

  // ---------- tiles ----------

  private async sales(date: string, f: DashboardFilter) {
    const p: unknown[] = [date];
    const w = where(f, p);
    const mp: unknown[] = [date, monthStart(date)];
    const mw = where(f, mp);
    const chan = f.storeOnly ? `v.channel = 'store'` : 'TRUE';
    const rows = await this.db.query<{
      channel: string;
      location_id: string;
      code: string;
      name: string;
      net: string;
      units: string;
    }>(
      `SELECT v.channel, v.location_id, l.code, l.name, round(sum(v.net_amount), 2)::text AS net, sum(v.qty)::text AS units
       FROM rpt.ctl_sales_line_v v JOIN org.location l ON l.id = v.location_id
       WHERE v.business_date = $1 AND ${w} AND ${chan}
       GROUP BY v.channel, v.location_id, l.code, l.name ORDER BY v.channel DESC, l.code`,
      p,
    );
    const mtd = await this.db.query<{ channel: string; net: string }>(
      `SELECT v.channel, round(sum(v.net_amount), 2)::text AS net FROM rpt.ctl_sales_line_v v
       WHERE v.business_date BETWEEN $2 AND $1 AND ${mw} AND ${chan} GROUP BY v.channel`,
      mp,
    );
    const sum = (xs: string[]) => xs.reduce((a, b) => a + Math.round(Number(b) * 100), 0) / 100;
    const store = rows.filter((r) => r.channel === 'store');
    const online = rows.filter((r) => r.channel === 'online');
    const fx = (n: number) => n.toFixed(2);
    const storeTotal = sum(store.map((r) => r.net));
    const onlineTotal = sum(online.map((r) => r.net));
    const mtdOf = (c: string) => sum(mtd.filter((m) => m.channel === c).map((m) => m.net));
    return {
      value: fx(storeTotal + onlineTotal),
      store: {
        netSales: fx(storeTotal),
        byLocation: store.map((r) => ({
          locationId: r.location_id,
          code: r.code,
          name: r.name,
          netSales: r.net,
          units: Number(r.units),
        })),
      },
      online: f.storeOnly
        ? null
        : { netSales: fx(onlineTotal), units: online.reduce((a, r) => a + Number(r.units), 0) },
      monthToDate: {
        from: monthStart(date),
        store: fx(mtdOf('store')),
        online: f.storeOnly ? null : fx(mtdOf('online')),
        total: fx(mtdOf('store') + mtdOf('online')),
      },
    };
  }

  private async salesTotal(date: string, f: DashboardFilter) {
    const p: unknown[] = [date];
    const w = where(f, p);
    const chan = f.storeOnly ? `v.channel = 'store'` : 'TRUE';
    const r = await this.db.one<{ net: string | null }>(
      `SELECT round(sum(v.net_amount), 2)::text AS net FROM rpt.ctl_sales_line_v v WHERE v.business_date = $1 AND ${w} AND ${chan}`,
      p,
    );
    return Number(r?.net ?? 0).toFixed(2);
  }

  private async stockOuts(f: DashboardFilter) {
    const p: unknown[] = [];
    const w = where(f, p);
    const stores = await this.db.query<{ location_id: string; code: string; n: string }>(
      `SELECT v.location_id, v.location_code AS code, count(*)::text AS n FROM rpt.ctl_stock_position_v v
       WHERE v.location_type = 'store' AND v.sku_active AND v.norm_max_qty > 0 AND v.free_qty <= 0 AND ${w}
       GROUP BY v.location_id, v.location_code ORDER BY v.location_code`,
      p,
    );
    let online: number | null = null;
    if (!f.storeOnly) {
      const p2: unknown[] = [];
      const w2 = where(f, p2, { loc: false });
      const r = await this.db.one<{ n: string }>(
        `SELECT count(*)::text AS n FROM (
           SELECT v.sku_id FROM rpt.ctl_stock_position_v v WHERE v.is_online_fulfilment AND v.sku_active AND ${w2}
           GROUP BY v.sku_id HAVING sum(v.free_qty) <= 0) x`,
        p2,
      );
      online = Number(r?.n ?? 0);
    }
    const storeCount = stores.reduce((a, r) => a + Number(r.n), 0);
    return {
      value: storeCount + (online ?? 0),
      store: {
        count: storeCount,
        byLocation: stores.map((r) => ({ locationId: r.location_id, code: r.code, count: Number(r.n) })),
      },
      online: online === null ? null : { count: online },
    };
  }

  private async ordersNotShipped(f: DashboardFilter, asOf: Date, k: ActiveKpi | undefined) {
    const [b1, b2] = (k?.params.bucketHours as number[] | undefined) ?? [24, 48];
    const p: unknown[] = [asOf, b1 ?? 24, b2 ?? 48];
    const w = where(f, p, { loc: false });
    const r = await this.db.one<{ total: string; lt: string; mid: string; gt: string; units: string | null }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE age < $2)::text AS lt,
              count(*) FILTER (WHERE age >= $2 AND age <= $3)::text AS mid,
              count(*) FILTER (WHERE age > $3)::text AS gt,
              sum(open_units)::text AS units
       FROM (SELECT v.*, extract(epoch FROM ($1::timestamptz - v.paid_at)) / 3600.0 AS age
             FROM rpt.ctl_open_online_order_v v WHERE ${w}) x`,
      p,
    );
    return {
      value: Number(r?.total ?? 0),
      units: Number(num(r?.units)),
      buckets: [
        { label: `< ${b1}h`, count: Number(r?.lt ?? 0) },
        { label: `${b1}-${b2}h`, count: Number(r?.mid ?? 0) },
        { label: `> ${b2}h`, count: Number(r?.gt ?? 0) },
      ],
    };
  }

  private async latePos(f: DashboardFilter, today: string, k: ActiveKpi | undefined) {
    const grace = k?.params.includeGraceDays === true;
    const p: unknown[] = [today, grace];
    const w = where(f, p, { loc: false });
    const rows = await this.db.query<{
      supplier_id: string;
      supplier_code: string;
      supplier_name: string;
      pos: string;
      open_qty: string;
      oldest: string;
    }>(
      `SELECT v.supplier_id, v.supplier_code, v.supplier_name, count(DISTINCT v.po_id)::text AS pos,
              sum(v.open_qty)::text AS open_qty, min(v.ex_factory_date)::text AS oldest
       FROM rpt.ctl_po_line_v v
       WHERE v.po_status IN ('approved','issued','in_production','partially_shipped')
         AND v.line_status NOT IN ('shipped','closed','cancelled') AND v.open_qty > 0
         AND v.ex_factory_date + CASE WHEN $2 THEN coalesce(v.grace_days, 0) ELSE 0 END < $1::date AND ${w}
       GROUP BY v.supplier_id, v.supplier_code, v.supplier_name ORDER BY count(DISTINCT v.po_id) DESC, v.supplier_code`,
      p,
    );
    return {
      value: rows.reduce((a, r) => a + Number(r.pos), 0),
      asOfDate: today,
      bySupplier: rows.map((r) => ({
        supplierId: r.supplier_id,
        code: r.supplier_code,
        name: r.supplier_name,
        poCount: Number(r.pos),
        openQty: r.open_qty,
        oldestExFactoryDate: r.oldest,
      })),
    };
  }

  private async returnsRate(date: string, f: DashboardFilter, k: ActiveKpi | undefined) {
    const days = Number(k?.params.windowDays ?? 30);
    const p: unknown[] = [addDays(date, -(days - 1)), date];
    const w = where(f, p);
    const chan = f.storeOnly ? `v.channel = 'store'` : 'TRUE';
    const [sold, ret] = await Promise.all([
      this.db.query<{ channel: string; q: string }>(
        `SELECT v.channel, sum(v.qty)::text AS q FROM rpt.ctl_sales_line_v v
         WHERE v.qty > 0 AND v.business_date BETWEEN $1 AND $2 AND ${w} AND ${chan} GROUP BY v.channel`,
        p,
      ),
      this.db.query<{ channel: string; q: string }>(
        `SELECT v.channel, sum(v.qty)::text AS q FROM rpt.ctl_return_line_v v
         WHERE v.return_date BETWEEN $1 AND $2 AND ${w} AND ${chan} GROUP BY v.channel`,
        p,
      ),
    ]);
    const of = (rows: { channel: string; q: string }[], c: string) =>
      Number(rows.find((r) => r.channel === c)?.q ?? 0);
    const rate = (r: number, s: number) => (s > 0 ? ((r / s) * 100).toFixed(2) : null);
    const ch = (c: string) => ({
      unitsSold: of(sold, c),
      unitsReturned: of(ret, c),
      ratePct: rate(of(ret, c), of(sold, c)),
    });
    const channels = f.storeOnly ? ['store'] : ['store', 'online'];
    const s = channels.reduce((a, c) => a + of(sold, c), 0);
    const r = channels.reduce((a, c) => a + of(ret, c), 0);
    return {
      value: rate(r, s),
      windowDays: days,
      from: p[0] as string,
      to: date,
      byChannel: { store: ch('store'), online: f.storeOnly ? null : ch('online') },
    };
  }

  // ---------- snapshot (06:30 IST job) ----------

  /** Store the dashboard for a business date for the group and for each legal entity with an active location. */
  async snapshot(date = addDays(istDate(), -1), legalEntityIds?: string[]) {
    const les =
      legalEntityIds ??
      (
        await this.db.query<{ id: string }>(
          `SELECT DISTINCT legal_entity_id AS id FROM org.location WHERE status = 'active'`,
        )
      ).map((r) => r.id);
    const scopes: [string, string[] | null][] = [
      ...(legalEntityIds ? [] : ([['all', null]] as [string, null][])),
      ...les.map((id) => [id, [id]] as [string, string[]]),
    ];
    for (const [key, ids] of scopes) {
      const data = await this.compute(date, { legalEntityIds: ids, locationIds: null, storeOnly: false });
      await this.db.query(
        `INSERT INTO ctl.dashboard_snapshot (id, business_date, scope_key, legal_entity_id, data, taken_at)
         VALUES ($5, $1, $2, $3, $4, now())
         ON CONFLICT (business_date, scope_key) DO UPDATE SET data = EXCLUDED.data, taken_at = now(), updated_at = now(),
           row_version = ctl.dashboard_snapshot.row_version + 1`,
        [date, key, ids?.[0] ?? null, JSON.stringify(data), uuidv7()],
      );
    }
    return scopes.length;
  }
}
