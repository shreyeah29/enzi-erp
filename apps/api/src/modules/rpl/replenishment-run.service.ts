import { Inject, Injectable, Logger } from '@nestjs/common';
import { StateMachine, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { type LocationInfo, OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { StockService, TransferService } from '../inv/index.js';
import { StyleService } from '../pim/index.js';
import { type NormRow, NormService } from './norm.service.js';
import { allocateSku, type Candidate, storeNeed } from './replenishment.js';
import type * as S from './rpl.schemas.js';
import { SALES_HISTORY_PORT, type SalesHistoryPort } from './sales-history.port.js';

type Status = 'proposed' | 'approved' | 'converted' | 'discarded';
type Action = 'approve' | 'convert' | 'discard';

/** Replenishment run lifecycle (spec §5.13). */
export const RunMachine = new StateMachine<Status, Action>('Replenishment run', {
  approve: { from: ['proposed'], to: 'approved' },
  convert: { from: ['approved'], to: 'converted' },
  discard: { from: ['proposed'], to: 'discarded' },
});

interface RunRow {
  id: string;
  run_no: string;
  source_location_id: string;
  ranking_window_days: number;
  status: Status;
  trigger: string;
  row_version: number;
}
interface LineRow {
  id: string;
  run_id: string;
  location_id: string;
  sku_id: string;
  need_qty: number;
  warehouse_free: number;
  proposed_qty: number;
  approved_qty: number | null;
  sales_rank: number;
}

const SUBJECT = 'rpl.replenishment_run';
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Today's date and weekday in IST (the scheduler's time zone, §7.9). */
export function istToday(now = new Date()): { date: string; day: string } {
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  return { date: ist.toISOString().slice(0, 10), day: DAY_NAMES[ist.getUTCDay()]! };
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Replenishment runs (spec §4.10, §6.6 W6, DQ 9.1-9.3, AC-43). A run reads store norms, INV positions and the sales
 * window, proposes per store-SKU `max − (on hand + in transit)` where that position is at or below min, and in a
 * shortage serves the best-selling store first. The merchandiser edits and approves; approval creates one approved
 * replenishment transfer order per store in INV.
 */
@Injectable()
export class ReplenishmentRunService {
  private readonly log = new Logger('RPL');

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(TransferService) private readonly transfers: TransferService,
    @Inject(NormService) private readonly norms: NormService,
    @Inject(SALES_HISTORY_PORT) private readonly sales: SalesHistoryPort,
  ) {}

  async setting<T>(key: string, fallback: T): Promise<T> {
    const r = await this.db.one<{ value: T }>(`SELECT value FROM rpl.setting WHERE key = $1`, [key]);
    return r ? r.value : fallback;
  }

  private async assertAt(perm: string, locationId: string) {
    const loc = await this.org.location(locationId);
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId });
    return loc;
  }

  // =====================================================================================================
  // Proposal
  // =====================================================================================================

  /** Stores a source warehouse replenishes and that have norms. */
  private async storesOf(sourceId: string): Promise<string[]> {
    const out: string[] = [];
    for (const id of await this.norms.storesWithNorms())
      if ((await this.norms.sourceFor(id)) === sourceId) out.push(id);
    return out;
  }

  /**
   * Store-SKU positions against norms: on hand (available), in transit (in-transit stock plus transfers to the store
   * not yet dispatched [ASM]) and need. Shared by runs and the "stores below min" report.
   */
  private async positions(storeIds: string[], asOf: string) {
    const norms = await this.norms.normsFor(storeIds, asOf);
    const skuIds = [...new Set(norms.map((n) => n.sku_id))];
    const pos = await this.stock.positions(skuIds, storeIds);
    const inbound = await this.transfers.pendingQty({ skuIds, locationIds: storeIds, direction: 'inbound' });
    const key = (l: string, s: string) => `${l}:${s}`;
    const posBy = new Map(pos.map((p) => [key(p.locationId, p.skuId), p]));
    const inbBy = new Map(inbound.map((p) => [key(p.locationId, p.skuId), p.qty]));
    return {
      skuIds,
      rows: norms.map((n: NormRow) => {
        const p = posBy.get(key(n.location_id, n.sku_id));
        const onHand = p?.available ?? 0;
        const inTransitStock = p?.inTransit ?? 0;
        const pendingInbound = inbBy.get(key(n.location_id, n.sku_id)) ?? 0;
        const inTransit = inTransitStock + pendingInbound;
        return {
          locationId: n.location_id,
          skuId: n.sku_id,
          minQty: n.min_qty,
          maxQty: n.max_qty,
          onHand,
          inTransitStock,
          pendingInbound,
          inTransit,
          need: storeNeed({ onHand, inTransit, minQty: n.min_qty, maxQty: n.max_qty }),
        };
      }),
    };
  }

  /** Free stock at the source per SKU: available − reserved − transfers already planned from it (draft/approved). */
  private async warehouseFree(sourceId: string, skuIds: string[]) {
    const pos = await this.stock.positions(skuIds, [sourceId]);
    const out = await this.transfers.pendingQty({ skuIds, locationIds: [sourceId], direction: 'outbound' });
    return new Map(
      skuIds.map((s) => [
        s,
        (pos.find((p) => p.skuId === s)?.free ?? 0) - (out.find((p) => p.skuId === s)?.qty ?? 0),
      ]),
    );
  }

  /** Start a run (manual: `POST /replenishment-runs`; scheduled: Mon/Thu 06:00). */
  async generate(v: S.RunIn & { trigger?: 'manual' | 'scheduled'; skipEmpty?: boolean }) {
    const source = await this.assertAt('rpl.run.manage', v.sourceLocationId);
    if (source.type !== 'warehouse')
      throw AppError.rule('RPL_SOURCE_NOT_WAREHOUSE', 'Runs replenish stores from a warehouse');
    const storeIds = v.locationIds ? [...new Set(v.locationIds)] : await this.storesOf(source.id);
    const stores: LocationInfo[] = [];
    for (const id of storeIds) {
      const s = await this.org.location(id);
      if (s.type !== 'store') throw AppError.rule('RPL_NOT_A_STORE', 'Runs replenish stores', { id });
      if (s.legalEntityId !== source.legalEntityId)
        throw AppError.rule(
          'RPL_SOURCE_CROSS_ENTITY',
          'A store is replenished from its own entity’s warehouse',
          {
            id,
          },
        );
      stores.push(s);
    }
    const windowDays = v.rankingWindowDays ?? Number(await this.setting('ranking_window_days', 28)); // [ASM OD-39] 28 days
    const { date: asOf } = istToday();
    const { skuIds, rows } = await this.positions(
      stores.map((s) => s.id),
      asOf,
    );
    const needy = rows.filter((r) => r.need > 0);
    const needSkus = [...new Set(needy.map((r) => r.skuId))];
    const info = (await this.styles.skuInfo(needSkus)) as { id: string; styleId: string }[];
    const styleOf = new Map(info.map((i) => [i.id, i.styleId]));
    const from = addDays(asOf, -windowDays);
    const sold = await this.sales.window({
      locationIds: stores.map((s) => s.id),
      skuIds: needSkus,
      styleIds: [...new Set(info.map((i) => i.styleId))],
      from,
      to: asOf,
    });
    const free = await this.warehouseFree(source.id, needSkus);
    const codeOf = new Map(stores.map((s) => [s.id, s.code]));

    const lines: Record<string, unknown>[] = [];
    let shortageSkus = 0;
    for (const skuId of needSkus) {
      const styleId = styleOf.get(skuId) ?? null;
      const cands = needy
        .filter((r) => r.skuId === skuId)
        .map((r) => ({
          ...r,
          locationCode: codeOf.get(r.locationId) ?? r.locationId,
          unitsSold: sold.bySku.get(`${r.locationId}:${skuId}`) ?? 0,
          styleUnitsSold: styleId ? (sold.byStyle.get(`${r.locationId}:${styleId}`) ?? 0) : 0,
        }));
      const whFree = free.get(skuId) ?? 0;
      const alloc = allocateSku(whFree, cands as Candidate[]);
      if (alloc.shortage) shortageSkus++;
      for (const a of alloc.lines) {
        const c = cands.find((x) => x.locationId === a.locationId)!;
        lines.push({
          id: uuidv7(),
          location_id: a.locationId,
          sku_id: skuId,
          style_id: styleId,
          on_hand: c.onHand,
          in_transit: c.inTransit,
          min_qty: c.minQty,
          max_qty: c.maxQty,
          need_qty: a.need,
          warehouse_free: whFree,
          sales_rank: a.rank,
          units_sold_window: a.unitsSold,
          style_units_sold_window: a.styleUnitsSold,
          proposed_qty: a.proposed,
          reason_trace: {
            rule: 'need = max − (on hand + in transit) when on hand + in transit ≤ min',
            onHand: c.onHand,
            inTransit: { stock: c.inTransitStock, pendingTransfers: c.pendingInbound, total: c.inTransit },
            position: c.onHand + c.inTransit,
            min: c.minQty,
            max: c.maxQty,
            need: a.need,
            warehouseFree: whFree,
            totalNeedForSku: alloc.totalNeed,
            shortage: alloc.shortage,
            ranking: {
              basis: 'units sold of the SKU, then of the style, then store code',
              windowDays,
              from,
              to: asOf,
              unitsSold: a.unitsSold,
              styleUnitsSold: a.styleUnitsSold,
              rank: a.rank,
              storesCompeting: alloc.lines.length,
            },
            availableBeforeThisStore: a.availableBefore,
            proposed: a.proposed,
          },
        });
      }
    }
    if (!lines.length && v.skipEmpty) return null;

    return this.db.tx(async () => {
      // A new run for a source supersedes its earlier unapproved proposals [ASM].
      const stale = await this.db.query<RunRow>(
        `SELECT * FROM rpl.replenishment_run WHERE source_location_id = $1 AND status = 'proposed' FOR UPDATE`,
        [source.id],
      );
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('rpl.run_seq')::text AS n`);
      const run = await insertRow<RunRow>(this.db, 'rpl.replenishment_run', {
        runNo: `RPL-${seq!.n.padStart(6, '0')}`,
        trigger: v.trigger ?? 'manual',
        sourceLocationId: source.id,
        rankingWindowDays: windowDays,
        note: v.note,
      });
      for (const s of stale) await this.move(s, 'discard', { note: `Superseded by ${run.run_no}` });
      const uid = RequestContext.userId();
      for (let i = 0; i < lines.length; i += 1000) {
        await this.db.query(
          `INSERT INTO rpl.replenishment_line (id, run_id, location_id, sku_id, style_id, on_hand, in_transit, min_qty, max_qty,
             need_qty, warehouse_free, sales_rank, units_sold_window, style_units_sold_window, proposed_qty, reason_trace,
             created_by, updated_by)
           SELECT x.id, $2, x.location_id, x.sku_id, x.style_id, x.on_hand, x.in_transit, x.min_qty, x.max_qty, x.need_qty,
             x.warehouse_free, x.sales_rank, x.units_sold_window, x.style_units_sold_window, x.proposed_qty, x.reason_trace, $3, $3
           FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, location_id uuid, sku_id uuid, style_id uuid, on_hand int, in_transit int,
             min_qty int, max_qty int, need_qty int, warehouse_free int, sales_rank int, units_sold_window int,
             style_units_sold_window int, proposed_qty int, reason_trace jsonb)`,
          [JSON.stringify(lines.slice(i, i + 1000)), run.id, uid],
        );
      }
      const summary = {
        stores: stores.length,
        normsEvaluated: rows.length,
        skusEvaluated: skuIds.length,
        lines: lines.length,
        shortageSkus,
        proposedUnits: lines.reduce((s, l) => s + (l.proposed_qty as number), 0),
      };
      await this.audit.record({
        action: 'create',
        subjectType: SUBJECT,
        subjectId: run.id,
        after: { ...run, ...summary, superseded: stale.map((s) => s.run_no) },
      });
      await this.outbox.publish('rpl.replenishment_run.proposed', SUBJECT, run.id, {
        runNo: run.run_no,
        sourceLocationId: source.id,
        trigger: run.trigger,
        ...summary,
      });
      return this.get(run.id);
    });
  }

  /**
   * Scheduled job (spec §7.9: Mon and Thu 06:00 IST, configurable in rpl.setting `run_days`). One run per supplying
   * warehouse for the stores that have norms; runs with nothing to propose are not stored.
   */
  async scheduledRun(now = new Date()) {
    const { day } = istToday(now);
    const days = await this.setting<string[]>('run_days', ['Mon', 'Thu']);
    if (!days.includes(day)) return { skipped: `not a run day (${day})` };
    const bySource = new Map<string, string[]>();
    let unsourced = 0;
    for (const id of await this.norms.storesWithNorms()) {
      const loc = await this.org.location(id);
      if (loc.status !== 'active') continue;
      const src = await this.norms.sourceFor(id);
      if (!src) {
        unsourced++;
        continue;
      }
      bySource.set(src, [...(bySource.get(src) ?? []), id]);
    }
    const runs: string[] = [];
    let failed = 0;
    for (const [src, stores] of bySource) {
      try {
        const r = await this.generate({
          sourceLocationId: src,
          locationIds: stores,
          trigger: 'scheduled',
          skipEmpty: true,
        });
        if (r) runs.push((r as unknown as { runNo: string }).runNo);
      } catch (e) {
        failed++;
        this.log.error(`replenishment run for ${src}: ${e instanceof Error ? e.message : e}`);
      }
    }
    return { runs, sources: bySource.size, unsourcedStores: unsourced, failed };
  }

  // =====================================================================================================
  // Review and approval
  // =====================================================================================================

  async list(q: z.infer<typeof S.RunListQuery>) {
    return toApiAll(
      await this.db.query(
        `SELECT r.*, (SELECT count(*)::int FROM rpl.replenishment_line l WHERE l.run_id = r.id) AS line_count,
           (SELECT coalesce(sum(proposed_qty), 0)::int FROM rpl.replenishment_line l WHERE l.run_id = r.id) AS proposed_units
         FROM rpl.replenishment_run r WHERE ($1::text IS NULL OR r.status = $1) AND ($2::uuid IS NULL OR r.source_location_id = $2)
         ORDER BY r.run_at DESC LIMIT $3`,
        [q.status ?? null, q.sourceLocationId ?? null, q.limit],
      ),
    );
  }

  async get(id: string, q: z.infer<typeof S.RunLineQuery> = {}) {
    const r = await this.db.one<RunRow>(`SELECT * FROM rpl.replenishment_run WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Replenishment run', id);
    const lines = await this.db.query(
      `SELECT * FROM rpl.replenishment_line WHERE run_id = $1 AND ($2::uuid IS NULL OR location_id = $2)
         AND (NOT $3::boolean OR (reason_trace->>'shortage')::boolean)
       ORDER BY sku_id, sales_rank`,
      [id, q.locationId ?? null, q.shortageOnly ?? false],
    );
    return { ...toApi(r), lines: toApiAll(lines), allowedActions: RunMachine.allowedActions(r.status) };
  }

  private async move(r: RunRow, action: Action, extra: Record<string, unknown> = {}) {
    const t = RunMachine.transition(r.status, action);
    if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
    const row = await updateRow<RunRow>(this.db, 'rpl.replenishment_run', r.id, {
      status: t.value,
      ...extra,
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: SUBJECT,
      subjectId: r.id,
      before: { status: r.status },
      after: { status: t.value, action, ...extra },
    });
    return row;
  }

  /** Per SKU, the approved total may not exceed the warehouse stock (§4.10 (c)). */
  private assertWithinStock(lines: LineRow[], free: (skuId: string) => number) {
    const total = new Map<string, number>();
    for (const l of lines)
      total.set(l.sku_id, (total.get(l.sku_id) ?? 0) + (l.approved_qty ?? l.proposed_qty));
    const over = [...total]
      .filter(([sku, q]) => q > 0 && q > free(sku))
      .map(([skuId, qty]) => ({ skuId, qty, warehouseFree: free(skuId) }));
    if (over.length)
      throw AppError.rule('RPL_EXCEEDS_WAREHOUSE', 'Approved quantities exceed the warehouse stock', {
        skus: over,
      });
  }

  /** Merchandiser edits approved quantities before approval (§4.10 (b) "Proposal review"). */
  async editLines(id: string, v: z.infer<typeof S.RunLinesPatch>) {
    return this.db.tx(async () => {
      const r = await lockRow<RunRow>(this.db, 'rpl.replenishment_run', id, 'Replenishment run');
      await this.assertAt('rpl.run.manage', r.source_location_id);
      if (r.status !== 'proposed')
        throw AppError.conflict('RPL_RUN_NOT_PROPOSED', 'Only a proposed run can be edited');
      const lines = await this.db.query<LineRow>(
        `SELECT * FROM rpl.replenishment_line WHERE run_id = $1 FOR UPDATE`,
        [id],
      );
      const changes = [];
      for (const e of v.lines) {
        const l = lines.find((x) => x.id === e.lineId);
        if (!l) throw AppError.notFound('Replenishment line', e.lineId);
        changes.push({ lineId: l.id, before: l.approved_qty ?? l.proposed_qty, after: e.approvedQty });
        l.approved_qty = e.approvedQty;
      }
      this.assertWithinStock(lines, (sku) => lines.find((l) => l.sku_id === sku)?.warehouse_free ?? 0);
      for (const e of v.lines)
        await updateRow(this.db, 'rpl.replenishment_line', e.lineId, { approvedQty: e.approvedQty });
      await updateRow(this.db, 'rpl.replenishment_run', id, {});
      await this.audit.record({ action: 'update', subjectType: SUBJECT, subjectId: id, after: { changes } });
      return this.get(id);
    });
  }

  async discard(id: string, note?: string) {
    return this.db.tx(async () => {
      const r = await lockRow<RunRow>(this.db, 'rpl.replenishment_run', id, 'Replenishment run');
      await this.assertAt('rpl.run.approve', r.source_location_id);
      await this.move(r, 'discard', { note });
      return this.get(id);
    });
  }

  /**
   * Approve (spec §8.2 `replenishment-runs/{id}/approve`, §6.6): re-check the warehouse stock, then create one approved
   * `replenishment` transfer order per store (lines with an approved quantity above zero) and mark the run converted.
   */
  async approve(id: string) {
    return this.db.tx(async () => {
      const r = await lockRow<RunRow>(this.db, 'rpl.replenishment_run', id, 'Replenishment run');
      await this.assertAt('rpl.run.approve', r.source_location_id);
      const lines = await this.db.query<LineRow>(
        `SELECT * FROM rpl.replenishment_line WHERE run_id = $1 ORDER BY location_id, sku_id FOR UPDATE`,
        [id],
      );
      const free = await this.warehouseFree(r.source_location_id, [...new Set(lines.map((l) => l.sku_id))]);
      this.assertWithinStock(lines, (sku) => free.get(sku) ?? 0);
      await this.move(r, 'approve', { approvedBy: RequestContext.userId(), approvedAt: new Date() });
      await this.db.query(
        `UPDATE rpl.replenishment_line SET approved_qty = coalesce(approved_qty, proposed_qty), updated_at = now(),
           row_version = row_version + 1 WHERE run_id = $1`,
        [id],
      );
      const byStore = new Map<string, LineRow[]>();
      for (const l of lines)
        if ((l.approved_qty ?? l.proposed_qty) > 0)
          byStore.set(l.location_id, [...(byStore.get(l.location_id) ?? []), l]);
      const transfers: { locationId: string; transferId: string; transferNo: string; units: number }[] = [];
      for (const [locationId, ls] of byStore) {
        const t = (await this.transfers.create({
          fromLocationId: r.source_location_id,
          toLocationId: locationId,
          transferType: 'replenishment',
          sourceType: SUBJECT,
          sourceId: id,
          note: `Replenishment ${r.run_no}`,
          lines: ls.map((l) => ({ skuId: l.sku_id, qty: l.approved_qty ?? l.proposed_qty })),
        })) as unknown as { id: string; transferNo: string };
        await this.transfers.approve(t.id);
        await this.db.query(`UPDATE rpl.replenishment_line SET transfer_id = $2 WHERE id = ANY($1::uuid[])`, [
          ls.map((l) => l.id),
          t.id,
        ]);
        transfers.push({
          locationId,
          transferId: t.id,
          transferNo: t.transferNo,
          units: ls.reduce((s, l) => s + (l.approved_qty ?? l.proposed_qty), 0),
        });
      }
      await this.move({ ...r, status: 'approved' }, 'convert', { convertedAt: new Date() });
      await this.outbox.publish('rpl.replenishment_run.converted', SUBJECT, id, {
        runNo: r.run_no,
        sourceLocationId: r.source_location_id,
        transfers,
      });
      return { ...(await this.get(id)), transfers };
    });
  }

  // =====================================================================================================
  // Reports (§4.10 (e))
  // =====================================================================================================

  /** Proposal vs approved and fill rate per store for one run. Fill rate = approved (or proposed) ÷ need. */
  async summary(id: string) {
    const r = await this.db.one<RunRow>(`SELECT * FROM rpl.replenishment_run WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Replenishment run', id);
    const rows = await this.db.query<{
      location_id: string;
      lines: number;
      need: number;
      proposed: number;
      approved: number | null;
      shortage_lines: number;
    }>(
      `SELECT location_id, count(*)::int AS lines, sum(need_qty)::int AS need, sum(proposed_qty)::int AS proposed,
         sum(approved_qty)::int AS approved, count(*) FILTER (WHERE (reason_trace->>'shortage')::boolean)::int AS shortage_lines
       FROM rpl.replenishment_line WHERE run_id = $1 GROUP BY location_id ORDER BY location_id`,
      [id],
    );
    const fill = (q: number, need: number) => (need > 0 ? Math.round((q / need) * 10000) / 10000 : 1);
    return {
      runId: id,
      runNo: r.run_no,
      status: r.status,
      stores: rows.map((x) => ({
        locationId: x.location_id,
        lines: x.lines,
        need: x.need,
        proposed: x.proposed,
        approved: x.approved,
        shortageLines: x.shortage_lines,
        proposedFillRate: fill(x.proposed, x.need),
        approvedFillRate: x.approved === null ? null : fill(x.approved, x.need),
      })),
    };
  }

  /** Stores below min, live (§4.10 (e)): store-SKUs whose on hand + in transit is at or below min with a need. */
  async belowMin(q: z.infer<typeof S.BelowMinQuery>) {
    const stores = q.locationId ? [q.locationId] : await this.norms.storesWithNorms();
    const { rows } = await this.positions(stores, istToday().date);
    const below = rows.filter((r) => r.need > 0);
    const perStore = new Map<string, number>();
    for (const b of below) perStore.set(b.locationId, (perStore.get(b.locationId) ?? 0) + 1);
    return {
      stores: [...perStore].map(([locationId, skus]) => ({ locationId, skusBelowMin: skus })),
      lines: below.slice(0, q.limit),
    };
  }
}
