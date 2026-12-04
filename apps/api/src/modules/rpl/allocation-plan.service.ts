import { Inject, Injectable } from '@nestjs/common';
import { StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { StockService, TransferService } from '../inv/index.js';
import { StyleService } from '../pim/index.js';
import { NormService } from './norm.service.js';
import { splitByCurve } from './replenishment.js';
import type * as S from './rpl.schemas.js';

type Status = 'draft' | 'approved' | 'converted' | 'cancelled';
type Action = 'approve' | 'convert' | 'cancel';

/** Allocation plan lifecycle (spec §5.13). */
export const PlanMachine = new StateMachine<Status, Action>('Allocation plan', {
  approve: { from: ['draft'], to: 'approved' },
  convert: { from: ['approved'], to: 'converted' },
  cancel: { from: ['draft'], to: 'cancelled' },
});

interface PlanRow {
  id: string;
  plan_no: string;
  plan_type: string;
  location_id: string;
  source_location_id: string;
  status: Status;
  transfer_id: string | null;
  row_version: number;
}

const SUBJECT = 'rpl.allocation_plan';

/**
 * Opening allocation (spec §4.10 (b), §6.6, DQ 6.5): stock for a new store, or a new drop, from the city's expected
 * demand. Demand is entered as quantities per style × size, or as a size curve × total units [ASM OD-40: both
 * accepted]. Approval converts the plan into one `opening_allocation` transfer order in INV.
 */
@Injectable()
export class AllocationPlanService {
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
  ) {}

  private async assertAt(perm: string, locationId: string) {
    const loc = await this.org.location(locationId);
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId });
    return loc;
  }

  /** Turn lines, size grids and size curves into SKU quantities (summed per SKU). */
  async expand(v: S.PlanContent): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const add = (sku: string, q: number) => q > 0 && out.set(sku, (out.get(sku) ?? 0) + q);
    const colourIds = [...new Set([...v.grids, ...v.curves].map((g) => g.styleColourId))];
    const colours = colourIds.length ? await this.styles.styleColourInfo(colourIds) : [];
    const skuOf = (styleColourId: string, sizeCode: string) => {
      const c = colours.find((x) => x.id === styleColourId);
      if (!c) throw AppError.notFound('Style colour', styleColourId);
      const k = c.skus.find((s) => s.sizeCode === sizeCode);
      if (!k)
        throw AppError.rule('RPL_SIZE_NOT_FOUND', 'No SKU for this colourway and size', {
          styleColourId,
          sizeCode,
        });
      return k.id;
    };
    for (const g of v.grids) for (const s of g.sizes) add(skuOf(g.styleColourId, s.sizeCode), s.qty);
    for (const c of v.curves) {
      const split = splitByCurve(
        c.totalUnits,
        c.curve.map((x) => ({ key: x.sizeCode, pct: x.pct })),
      );
      for (const [size, q] of split) add(skuOf(c.styleColourId, size), q);
    }
    if (v.lines.length) {
      const known = (await this.styles.skuInfo(v.lines.map((l) => l.skuId))) as { id: string }[];
      for (const l of v.lines) {
        if (!known.some((k) => k.id === l.skuId)) throw AppError.notFound('SKU', l.skuId);
        add(l.skuId, l.qty);
      }
    }
    return out;
  }

  async list(q: z.infer<typeof S.PlanListQuery>) {
    return toApiAll(
      await this.db.query(
        `SELECT p.*, (SELECT count(*)::int FROM rpl.allocation_plan_line l WHERE l.plan_id = p.id) AS line_count,
           (SELECT coalesce(sum(qty), 0)::int FROM rpl.allocation_plan_line l WHERE l.plan_id = p.id) AS total_qty
         FROM rpl.allocation_plan p WHERE ($1::text IS NULL OR p.status = $1) AND ($2::uuid IS NULL OR p.location_id = $2)
         ORDER BY p.created_at DESC LIMIT $3`,
        [q.status ?? null, q.locationId ?? null, q.limit],
      ),
    );
  }

  async get(id: string) {
    const p = await this.db.one<PlanRow>(`SELECT * FROM rpl.allocation_plan WHERE id = $1`, [id]);
    if (!p) throw AppError.notFound('Allocation plan', id);
    const lines = await this.db.query<{ sku_id: string; qty: number }>(
      `SELECT * FROM rpl.allocation_plan_line WHERE plan_id = $1 ORDER BY created_at, id`,
      [id],
    );
    const info = (await this.styles.skuInfo(lines.map((l) => l.sku_id))) as {
      id: string;
      skuCode: string;
      styleCode: string;
      colourCode: string;
      sizeCode: string;
    }[];
    return {
      ...toApi(p),
      totalQty: lines.reduce((s, l) => s + l.qty, 0),
      lines: toApiAll(lines).map((l) => {
        const i = info.find((x) => x.id === l.skuId);
        return {
          ...l,
          skuCode: i?.skuCode,
          styleCode: i?.styleCode,
          colourCode: i?.colourCode,
          sizeCode: i?.sizeCode,
        };
      }),
      allowedActions: PlanMachine.allowedActions(p.status),
    };
  }

  async create(v: S.PlanIn) {
    const store = await this.assertAt('rpl.plan.manage', v.locationId);
    if (store.type !== 'store')
      throw AppError.rule('RPL_NOT_A_STORE', 'Allocation plans are made for stores');
    const sourceId = v.sourceLocationId ?? (await this.norms.sourceFor(store.id));
    if (!sourceId) throw AppError.rule('RPL_NO_SOURCE', 'No supplying warehouse: give sourceLocationId');
    const source = await this.org.location(sourceId);
    if (source.legalEntityId !== store.legalEntityId)
      throw AppError.rule('RPL_SOURCE_CROSS_ENTITY', 'The warehouse must belong to the store’s legal entity');
    const qty = await this.expand(v);
    if (!qty.size) throw AppError.badRequest('RPL_PLAN_EMPTY', 'The plan has no quantities');
    return this.db.tx(async () => {
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('rpl.plan_seq')::text AS n`);
      const p = await insertRow<PlanRow>(this.db, 'rpl.allocation_plan', {
        planNo: `ALP-${seq!.n.padStart(6, '0')}`,
        planType: v.planType,
        locationId: store.id,
        sourceLocationId: source.id,
        seasonId: v.seasonId,
        dropReleaseId: v.dropReleaseId,
        demandBasisNote: v.demandBasisNote,
      });
      await this.writeLines(p.id, qty);
      await this.audit.record({
        action: 'create',
        subjectType: SUBJECT,
        subjectId: p.id,
        after: { ...p, lines: Object.fromEntries(qty) },
      });
      return this.get(p.id);
    });
  }

  private async writeLines(planId: string, qty: Map<string, number>) {
    await this.db.query(`DELETE FROM rpl.allocation_plan_line WHERE plan_id = $1`, [planId]);
    for (const [skuId, q] of qty)
      await insertRow(this.db, 'rpl.allocation_plan_line', { planId, skuId, qty: q });
  }

  /** Replace the plan's quantities while it is a draft. */
  async replaceLines(id: string, v: S.PlanContent) {
    const qty = await this.expand(v);
    if (!qty.size) throw AppError.badRequest('RPL_PLAN_EMPTY', 'The plan has no quantities');
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'rpl.allocation_plan', id, 'Allocation plan');
      await this.assertAt('rpl.plan.manage', p.location_id);
      if (p.status !== 'draft')
        throw AppError.conflict('RPL_PLAN_NOT_DRAFT', 'Only a draft plan can be edited');
      const before = await this.db.query(
        `SELECT sku_id, qty FROM rpl.allocation_plan_line WHERE plan_id = $1`,
        [id],
      );
      await this.writeLines(id, qty);
      await updateRow(this.db, 'rpl.allocation_plan', id, {});
      await this.audit.record({
        action: 'update',
        subjectType: SUBJECT,
        subjectId: id,
        before: { lines: before },
        after: { lines: Object.fromEntries(qty) },
      });
      return this.get(id);
    });
  }

  private async move(p: PlanRow, action: Action, extra: Record<string, unknown> = {}) {
    const r = PlanMachine.transition(p.status, action);
    if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
    const row = await updateRow<PlanRow>(this.db, 'rpl.allocation_plan', p.id, { status: r.value, ...extra });
    await this.audit.record({
      action: 'state_change',
      subjectType: SUBJECT,
      subjectId: p.id,
      before: { status: p.status },
      after: { status: r.value, action, ...extra },
    });
    return row;
  }

  async cancel(id: string) {
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'rpl.allocation_plan', id, 'Allocation plan');
      await this.assertAt('rpl.plan.manage', p.location_id);
      await this.move(p, 'cancel');
      return this.get(id);
    });
  }

  /**
   * Approve: check the warehouse can cover every line (free stock less transfers already planned from it), then
   * convert into one approved `opening_allocation` transfer order (§6.6 "Opening stock for a new store").
   */
  async approve(id: string) {
    return this.db.tx(async () => {
      const p = await lockRow<PlanRow>(this.db, 'rpl.allocation_plan', id, 'Allocation plan');
      await this.assertAt('rpl.plan.approve', p.location_id);
      const lines = await this.db.query<{ sku_id: string; qty: number }>(
        `SELECT sku_id, qty FROM rpl.allocation_plan_line WHERE plan_id = $1`,
        [id],
      );
      const skuIds = lines.map((l) => l.sku_id);
      const pos = await this.stock.positions(skuIds, [p.source_location_id]);
      const pending = await this.transfers.pendingQty({
        skuIds,
        locationIds: [p.source_location_id],
        direction: 'outbound',
      });
      const short = lines
        .map((l) => {
          const free =
            (pos.find((x) => x.skuId === l.sku_id)?.free ?? 0) -
            (pending.find((x) => x.skuId === l.sku_id)?.qty ?? 0);
          return { skuId: l.sku_id, qty: l.qty, warehouseFree: free };
        })
        .filter((x) => x.qty > x.warehouseFree);
      if (short.length)
        throw AppError.rule(
          'RPL_PLAN_EXCEEDS_STOCK',
          'The warehouse does not hold enough stock for this plan',
          {
            lines: short,
          },
        );
      await this.move(p, 'approve', { approvedBy: RequestContext.userId(), approvedAt: new Date() });
      const t = (await this.transfers.create({
        fromLocationId: p.source_location_id,
        toLocationId: p.location_id,
        transferType: 'opening_allocation',
        sourceType: SUBJECT,
        sourceId: id,
        note: `Opening allocation ${p.plan_no}`,
        lines: lines.map((l) => ({ skuId: l.sku_id, qty: l.qty })),
      })) as unknown as { id: string; transferNo: string };
      await this.transfers.approve(t.id);
      await this.move({ ...p, status: 'approved' }, 'convert', { transferId: t.id });
      await this.outbox.publish('rpl.allocation_plan.converted', SUBJECT, id, {
        planNo: p.plan_no,
        planType: p.plan_type,
        locationId: p.location_id,
        sourceLocationId: p.source_location_id,
        transferId: t.id,
        transferNo: t.transferNo,
        totalQty: lines.reduce((s, l) => s + l.qty, 0),
      });
      return this.get(id);
    });
  }
}
