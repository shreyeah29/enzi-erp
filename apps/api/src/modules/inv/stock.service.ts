import { Inject, Injectable } from '@nestjs/common';
import { Decimal, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { type LegalEntityInfo, type LocationInfo, OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { MaterialService, RangeService, StyleService } from '../pim/index.js';
import type * as S from './inv.schemas.js';
import {
  allocate,
  applyCost,
  MOVEMENT_TYPES,
  type MovementType,
  onlineAvailable,
  revalue,
  STOCK_STATUSES,
  type StockStatus,
} from './stock-math.js';

type Num = string | number | Decimal;

/** One stock movement to post (spec §5.10.4). Positive qty adds stock, negative removes it. */
export interface MovementInput {
  movementType: MovementType;
  skuId?: string | null;
  materialId?: string | null;
  locationId: string;
  /** Defaults to the location's default bin. */
  binId?: string | null;
  stockStatus: StockStatus;
  /** Defaults to the location's legal entity. */
  ownerLegalEntityId?: string | null;
  qty: Num;
  /** Only for valued receipts (positive qty): re-weights the average cost. Otherwise the average is used. */
  unitCost?: Num | null;
  sourceType: string;
  sourceId: string;
  sourceLineId?: string | null;
  reasonCodeId?: string | null;
  reversalOfId?: string | null;
  /** YYYY-MM-DD; defaults to today in the owner's time zone. */
  businessDate?: string;
}

export interface PostedMovement {
  id: string;
  movementNo: string;
  movementType: MovementType;
  itemType: 'sku' | 'material';
  skuId: string | null;
  materialId: string | null;
  locationId: string;
  binId: string;
  stockStatus: StockStatus;
  ownerLegalEntityId: string;
  qty: string;
  unitCost: string;
  value: string;
  currency: string;
  qtyOnHand: string;
  businessDate: string;
}

export interface ReserveInput {
  skuId: string;
  locationId: string;
  qty: number;
  sourceType: 'online_order_line' | 'transfer_line';
  sourceId: string;
  /** null = no expiry (transfers). Undefined = the configured default TTL. */
  expiresAt?: Date | null;
}

interface BalanceRow {
  id: string;
  item_type: 'sku' | 'material';
  sku_id: string | null;
  material_id: string | null;
  location_id: string;
  bin_id: string;
  stock_status: StockStatus;
  owner_legal_entity_id: string;
  qty_on_hand: string;
  qty_reserved: string;
}
interface CostRow {
  id: string;
  avg_unit_cost: string;
  qty_basis: string;
  currency: string;
}
interface BinRow {
  id: string;
  location_id: string;
  code: string;
  status: string;
  is_default: boolean;
}
interface ReservationRow {
  id: string;
  sku_id: string;
  location_id: string;
  qty: number;
  qty_consumed: number;
  source_type: string;
  source_id: string;
  status: string;
}

const DEFAULT_BIN_TYPE: Record<string, string> = {
  warehouse: 'pick',
  store: 'store_floor',
  in_transit: 'reserve',
  customs: 'reserve',
  supplier_site: 'reserve',
  office: 'reserve',
};

/**
 * The stock ledger (spec §4.8, §5.10). The only way stock changes: every quantity change is one immutable
 * inv.stock_movement row; inv.stock_balance and inv.item_cost are updated in the same transaction under row locks.
 * WMS, LGX, POS, OMS, RTN, RPL and QA post through this service.
 */
@Injectable()
export class StockService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(MaterialService) private readonly materials: MaterialService,
    @Inject(RangeService) private readonly range: RangeService,
  ) {}

  // =====================================================================================================
  // Bins (inv owns bins, §3.4)
  // =====================================================================================================

  /** The location's default bin, created on first use (§5.10.2: the "no bin" case never arises). */
  async defaultBin(locationId: string): Promise<string> {
    const found = await this.db.one<{ id: string }>(
      `SELECT id FROM inv.storage_bin WHERE location_id = $1 AND is_default`,
      [locationId],
    );
    if (found) return found.id;
    const loc = await this.org.location(locationId);
    await this.db.query(
      `INSERT INTO inv.storage_bin (id, location_id, code, bin_type, is_default) VALUES ($1,$2,'DEFAULT',$3,true)
       ON CONFLICT DO NOTHING`,
      [uuidv7(), locationId, DEFAULT_BIN_TYPE[loc.type] ?? 'reserve'],
    );
    const row = await this.db.one<{ id: string }>(
      `SELECT id FROM inv.storage_bin WHERE location_id = $1 AND (is_default OR code = 'DEFAULT') ORDER BY is_default DESC LIMIT 1`,
      [locationId],
    );
    return row!.id;
  }

  /**
   * WMS: the location's first active bin of a working type (quarantine, damaged, returns, dispatch), created with the
   * type's name as its code on first use, so receipts always have somewhere to land.
   */
  async systemBin(
    locationId: string,
    binType: 'quarantine' | 'damaged' | 'returns' | 'dispatch',
  ): Promise<string> {
    const find = () =>
      this.db.one<{ id: string }>(
        `SELECT id FROM inv.storage_bin WHERE location_id = $1 AND bin_type = $2 AND status = 'active' ORDER BY code LIMIT 1`,
        [locationId, binType],
      );
    const found = await find();
    if (found) return found.id;
    await this.defaultBin(locationId);
    await this.db.query(
      `INSERT INTO inv.storage_bin (id, location_id, code, bin_type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [uuidv7(), locationId, binType.toUpperCase(), binType],
    );
    const row = await find();
    if (!row) throw AppError.rule('INV_NO_SYSTEM_BIN', `No active ${binType} bin at this location`);
    return row.id;
  }

  /** WMS / handheld: a bin by id or by its scanned code at a location. */
  async bin(locationId: string, ref: { binId?: string | null; code?: string | null }) {
    const b = ref.binId
      ? await this.db.one<BinRow & { bin_type: string }>(`SELECT * FROM inv.storage_bin WHERE id = $1`, [
          ref.binId,
        ])
      : await this.db.one<BinRow & { bin_type: string }>(
          `SELECT * FROM inv.storage_bin WHERE location_id = $1 AND code = $2`,
          [locationId, (ref.code ?? '').toUpperCase()],
        );
    if (!b || b.location_id !== locationId) throw AppError.notFound('Bin', ref.binId ?? ref.code ?? '');
    return { id: b.id, code: b.code, binType: b.bin_type, status: b.status, isDefault: b.is_default };
  }

  /** WMS: the bins (and quantities) a reservation holds stock in, so pick tasks send pickers to the right bin. */
  async reservationAllocations(reservationId: string) {
    return this.db.query<{ binId: string; qty: number }>(
      `SELECT b.bin_id AS "binId", a.qty FROM inv.reservation_allocation a JOIN inv.stock_balance b ON b.id = a.balance_id
       JOIN inv.storage_bin sb ON sb.id = b.bin_id WHERE a.reservation_id = $1 ORDER BY sb.code`,
      [reservationId],
    );
  }

  async listBins(locationId: string) {
    await this.defaultBin(locationId);
    return toApiAll(
      await this.db.query(`SELECT * FROM inv.storage_bin WHERE location_id = $1 ORDER BY code`, [locationId]),
    );
  }

  async createBin(v: z.infer<typeof S.BinIn>) {
    const loc = await this.org.location(v.locationId);
    await this.access.assert('inv.bin.manage', { legalEntityId: loc.legalEntityId, locationId: loc.id });
    return this.db.tx(async () => {
      await this.defaultBin(v.locationId);
      const dup = await this.db.one(`SELECT 1 FROM inv.storage_bin WHERE location_id = $1 AND code = $2`, [
        v.locationId,
        v.code,
      ]);
      if (dup) throw AppError.conflict('INV_BIN_EXISTS', `Bin ${v.code} already exists at this location`);
      const row = await insertRow<{ id: string }>(this.db, 'inv.storage_bin', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'inv.storage_bin',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  async updateBin(id: string, v: z.infer<typeof S.BinPatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await this.db.one<BinRow>(`SELECT * FROM inv.storage_bin WHERE id = $1 FOR UPDATE`, [
        id,
      ]);
      if (!before) throw AppError.notFound('Bin', id);
      const loc = await this.org.location(before.location_id);
      await this.access.assert('inv.bin.manage', { legalEntityId: loc.legalEntityId, locationId: loc.id });
      if (v.status === 'blocked' && before.is_default)
        throw AppError.rule('INV_DEFAULT_BIN_BLOCK', 'The default bin of a location cannot be blocked');
      const row = await updateRow(this.db, 'inv.storage_bin', id, v, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'inv.storage_bin',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  private async resolveBin(locationId: string, binId: string | null | undefined, inbound: boolean) {
    if (!binId) return this.defaultBin(locationId);
    const b = await this.db.one<BinRow>(`SELECT * FROM inv.storage_bin WHERE id = $1`, [binId]);
    if (!b || b.location_id !== locationId)
      throw AppError.rule('INV_BIN_LOCATION', 'The bin does not belong to the location', {
        binId,
        locationId,
      });
    if (inbound && b.status === 'blocked')
      throw AppError.rule('INV_BIN_BLOCKED', `Bin ${b.code} is blocked`, { binId });
    return b.id;
  }

  // =====================================================================================================
  // Ledger posting
  // =====================================================================================================

  post(m: MovementInput): Promise<PostedMovement> {
    return this.postMovements([m]).then((r) => r[0]!);
  }

  /**
   * Post movements atomically (joins the caller's transaction). Rules:
   * - a legal entity with holds_stock = false (SG) may own stock only in transit at a virtual in-transit or customs
   *   location (§5.4 legal_entity.holds_stock, AC-01);
   * - no balance may go negative, and on-hand may never drop below what is reserved (§4.8 (c));
   * - postings into a closed fiscal period are refused.
   */
  async postMovements(input: MovementInput[]): Promise<PostedMovement[]> {
    if (!input.length) return [];
    return this.db.tx(async () => {
      const locs = new Map<string, LocationInfo>();
      const les = new Map<string, LegalEntityInfo>();
      const location = async (id: string) => {
        let l = locs.get(id);
        if (!l) locs.set(id, (l = await this.org.location(id)));
        return l;
      };
      const entity = async (id: string) => {
        let e = les.get(id);
        if (!e) les.set(id, (e = await this.org.legalEntity(id)));
        return e;
      };

      // 1. Resolve and validate every movement.
      const resolved: {
        m: MovementInput;
        qty: Decimal;
        loc: LocationInfo;
        owner: LegalEntityInfo;
        binId: string;
        businessDate: string;
      }[] = [];
      for (const m of input) {
        if (!MOVEMENT_TYPES.includes(m.movementType))
          throw AppError.badRequest('INV_MOVEMENT_TYPE', `Unknown movement type ${m.movementType}`);
        if (!STOCK_STATUSES.includes(m.stockStatus))
          throw AppError.badRequest('INV_STOCK_STATUS', `Unknown stock status ${m.stockStatus}`);
        if (!!m.skuId === !!m.materialId)
          throw AppError.badRequest('INV_ITEM', 'A movement needs exactly one of skuId / materialId');
        const qty = Decimal.of(m.qty);
        if (qty.isZero()) throw AppError.rule('INV_QTY_ZERO', 'A movement quantity cannot be zero');
        const loc = await location(m.locationId);
        const owner = await entity(m.ownerLegalEntityId ?? loc.legalEntityId);
        if (!owner.holdsStock) {
          const virtual = loc.type === 'in_transit' || loc.type === 'customs';
          if (m.stockStatus !== 'in_transit' || !virtual)
            throw AppError.rule(
              'INV_OWNER_HOLDS_NO_STOCK',
              `${owner.code} does not hold stock: it may own goods only in transit at a virtual in-transit location`,
              { ownerLegalEntityId: owner.id, locationId: loc.id, stockStatus: m.stockStatus },
            );
        }
        const binId = await this.resolveBin(loc.id, m.binId, qty.gt(0));
        const businessDate = m.businessDate ?? (await this.today(owner.timezone));
        await this.numbering.assertOpen(owner.id, businessDate);
        resolved.push({ m, qty, loc, owner, binId, businessDate });
      }

      // 2. Lock balance and cost rows in a stable order (no deadlocks between concurrent postings).
      const itemOf = (r: (typeof resolved)[number]) => (r.m.skuId ?? r.m.materialId)!;
      const balKey = (r: (typeof resolved)[number]) =>
        [itemOf(r), r.loc.id, r.binId, r.m.stockStatus, r.owner.id].join('|');
      const costKey = (r: (typeof resolved)[number]) => [itemOf(r), r.owner.id].join('|');
      const balances = new Map<string, BalanceRow>();
      const costs = new Map<string, CostRow>();
      for (const r of [...resolved].sort((a, b) => balKey(a).localeCompare(balKey(b)))) {
        if (balances.has(balKey(r))) continue;
        balances.set(balKey(r), await this.lockBalance(r.m, r.loc.id, r.binId, r.m.stockStatus, r.owner.id));
      }
      for (const r of [...resolved].sort((a, b) => costKey(a).localeCompare(costKey(b)))) {
        if (costs.has(costKey(r))) continue;
        costs.set(costKey(r), await this.lockCost(r.m, r.owner));
      }

      // 3. Write ledger rows, balances and costs.
      const out: PostedMovement[] = [];
      const uoms = await this.uoms(input);
      for (const r of resolved) {
        const bal = balances.get(balKey(r))!;
        const cost = costs.get(costKey(r))!;
        const onHand = Decimal.of(bal.qty_on_hand).add(r.qty);
        const reserved = Decimal.of(bal.qty_reserved);
        if (onHand.isNegative())
          throw AppError.rule('INV_NEGATIVE_STOCK', 'Not enough stock: the balance would go negative', {
            skuId: r.m.skuId ?? null,
            materialId: r.m.materialId ?? null,
            locationId: r.loc.id,
            binId: r.binId,
            stockStatus: r.m.stockStatus,
            onHand: bal.qty_on_hand,
            qty: r.qty.toString(),
          });
        if (onHand.lt(reserved))
          throw AppError.rule('INV_STOCK_RESERVED', 'The stock is reserved and cannot be moved', {
            skuId: r.m.skuId ?? null,
            locationId: r.loc.id,
            onHand: bal.qty_on_hand,
            reserved: bal.qty_reserved,
          });
        const c = applyCost(
          { avg: Decimal.of(cost.avg_unit_cost), basis: Decimal.of(cost.qty_basis) },
          r.qty,
          r.m.unitCost === undefined || r.m.unitCost === null ? null : Decimal.of(r.m.unitCost),
        );
        const id = uuidv7();
        const row = await this.db.one<{ movement_no: string; posted_at: Date }>(
          `INSERT INTO inv.stock_movement (id, movement_type, item_type, sku_id, material_id, location_id, bin_id, stock_status,
             owner_legal_entity_id, qty, uom, unit_cost, value, currency, source_type, source_id, source_line_id, reason_code_id,
             reversal_of_id, posted_by, business_date)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
           RETURNING movement_no::text, posted_at`,
          [
            id,
            r.m.movementType,
            r.m.skuId ? 'sku' : 'material',
            r.m.skuId ?? null,
            r.m.materialId ?? null,
            r.loc.id,
            r.binId,
            r.m.stockStatus,
            r.owner.id,
            r.qty.toFixed(3),
            uoms.get(itemOf(r)) ?? 'PCS',
            c.unitCost.toFixed(4),
            c.value.toFixed(4),
            cost.currency,
            r.m.sourceType,
            r.m.sourceId,
            r.m.sourceLineId ?? null,
            r.m.reasonCodeId ?? null,
            r.m.reversalOfId ?? null,
            RequestContext.userId(),
            r.businessDate,
          ],
        );
        await this.db.query(
          `UPDATE inv.stock_balance SET qty_on_hand = $2, last_movement_no = $3, updated_at = now() WHERE id = $1`,
          [bal.id, onHand.toFixed(3), row!.movement_no],
        );
        bal.qty_on_hand = onHand.toFixed(3);
        await this.db.query(
          `UPDATE inv.item_cost SET avg_unit_cost = $2, qty_basis = $3, updated_at = now() WHERE id = $1`,
          [cost.id, c.avg.toFixed(4), c.basis.toFixed(3)],
        );
        cost.avg_unit_cost = c.avg.toFixed(4);
        cost.qty_basis = c.basis.toFixed(3);
        out.push({
          id,
          movementNo: row!.movement_no,
          movementType: r.m.movementType,
          itemType: r.m.skuId ? 'sku' : 'material',
          skuId: r.m.skuId ?? null,
          materialId: r.m.materialId ?? null,
          locationId: r.loc.id,
          binId: r.binId,
          stockStatus: r.m.stockStatus,
          ownerLegalEntityId: r.owner.id,
          qty: r.qty.toString(),
          unitCost: c.unitCost.toFixed(4),
          value: c.value.toFixed(4),
          currency: cost.currency,
          qtyOnHand: onHand.toString(),
          businessDate: r.businessDate,
        });
      }
      const skuIds = [...new Set(out.flatMap((o) => (o.skuId ? [o.skuId] : [])))];
      await this.styles.markSkuActivity(skuIds);
      // `inv.stock.changed` is batched: one event per posting call (§4.8 (d)).
      await this.outbox.publish('inv.stock.changed', 'inv.stock_movement', out[0]!.id, {
        movements: out.map((o) => ({
          movementNo: o.movementNo,
          movementType: o.movementType,
          skuId: o.skuId,
          materialId: o.materialId,
          locationId: o.locationId,
          binId: o.binId,
          stockStatus: o.stockStatus,
          ownerLegalEntityId: o.ownerLegalEntityId,
          qty: o.qty,
          value: o.value,
          qtyOnHand: o.qtyOnHand,
          sourceType: input[0]!.sourceType,
          sourceId: input[0]!.sourceId,
        })),
      });
      return out;
    });
  }

  /** Reverse earlier movements (void, cancellation): new rows with the opposite sign, same cost. */
  async reverse(movementIds: string[], source: { sourceType: string; sourceId: string }) {
    return this.db.tx(async () => {
      const rows = await this.db.query<{
        id: string;
        movement_type: MovementType;
        sku_id: string | null;
        material_id: string | null;
        location_id: string;
        bin_id: string;
        stock_status: StockStatus;
        owner_legal_entity_id: string;
        qty: string;
        unit_cost: string;
        source_line_id: string | null;
        reason_code_id: string | null;
      }>(`SELECT * FROM inv.stock_movement WHERE id = ANY($1::uuid[]) ORDER BY movement_no`, [movementIds]);
      if (rows.length !== new Set(movementIds).size) throw AppError.notFound('Stock movement');
      const already = await this.db.one(
        `SELECT 1 FROM inv.stock_movement WHERE reversal_of_id = ANY($1::uuid[]) LIMIT 1`,
        [movementIds],
      );
      if (already) throw AppError.conflict('INV_ALREADY_REVERSED', 'A movement was already reversed');
      return this.postMovements(
        rows.map((r) => ({
          movementType: r.movement_type,
          skuId: r.sku_id,
          materialId: r.material_id,
          locationId: r.location_id,
          binId: r.bin_id,
          stockStatus: r.stock_status,
          ownerLegalEntityId: r.owner_legal_entity_id,
          qty: Decimal.of(r.qty).neg(),
          // A reversed issue re-enters at its original cost.
          unitCost: Decimal.of(r.qty).isNegative() ? r.unit_cost : null,
          sourceType: source.sourceType,
          sourceId: source.sourceId,
          sourceLineId: r.source_line_id,
          reasonCodeId: r.reason_code_id,
          reversalOfId: r.id,
        })),
      );
    });
  }

  /** Move stock between statuses (and optionally bins) at one location: two movements, net zero. */
  async changeStatus(v: {
    skuId?: string | null;
    materialId?: string | null;
    locationId: string;
    binId?: string | null;
    toBinId?: string | null;
    fromStatus: StockStatus;
    toStatus: StockStatus;
    qty: Num;
    movementType?: MovementType;
    sourceType: string;
    sourceId: string;
    sourceLineId?: string | null;
    reasonCodeId?: string | null;
    ownerLegalEntityId?: string | null;
  }): Promise<PostedMovement[]> {
    const qty = Decimal.of(v.qty);
    if (!qty.gt(0)) throw AppError.rule('INV_QTY_POSITIVE', 'Quantity must be positive');
    const base = {
      movementType: v.movementType ?? ('status_change' as const),
      skuId: v.skuId ?? null,
      materialId: v.materialId ?? null,
      locationId: v.locationId,
      ownerLegalEntityId: v.ownerLegalEntityId ?? null,
      sourceType: v.sourceType,
      sourceId: v.sourceId,
      sourceLineId: v.sourceLineId ?? null,
      reasonCodeId: v.reasonCodeId ?? null,
    };
    return this.postMovements([
      { ...base, binId: v.binId ?? null, stockStatus: v.fromStatus, qty: qty.neg() },
      { ...base, binId: v.toBinId ?? v.binId ?? null, stockStatus: v.toStatus, qty },
    ]);
  }

  /** Store / warehouse "move to damaged" and similar (§10.7). */
  async statusChangeRequest(v: z.infer<typeof S.StatusChangeIn>) {
    const loc = await this.org.location(v.locationId);
    await this.access.assert('inv.stock.status_change', {
      legalEntityId: loc.legalEntityId,
      locationId: loc.id,
    });
    return this.db.tx(async () => {
      const reasonCodeId = v.reasonCode
        ? await this.org.assertReason('adjustment', v.reasonCode, v.note)
        : null;
      const sourceId = uuidv7();
      const moved = await this.changeStatus({
        ...v,
        sourceType: 'inv.status_change',
        sourceId,
        reasonCodeId,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'inv.status_change',
        subjectId: sourceId,
        after: { ...v, movements: moved.map((m) => m.movementNo) },
      });
      return { sourceId, movements: moved };
    });
  }

  /**
   * LGX hook: landed-cost finalisation revalues stock still on hand; the share for goods already sold goes to COGS
   * (§6.4, [ASM OD-45]). Value only: no ledger row (qty-0 movements are not allowed, §5.10.4).
   */
  async applyLandedCost(v: {
    skuId?: string | null;
    materialId?: string | null;
    legalEntityId: string;
    amount: Num;
    qtyAffected: Num;
    sourceType: string;
    sourceId: string;
  }) {
    return this.db.tx(async () => {
      const le = await this.org.legalEntity(v.legalEntityId);
      const cost = await this.lockCost({ skuId: v.skuId ?? null, materialId: v.materialId ?? null }, le);
      const before = { avg: Decimal.of(cost.avg_unit_cost), basis: Decimal.of(cost.qty_basis) };
      const amount = Decimal.of(v.amount);
      const qtyAffected = Decimal.of(v.qtyAffected);
      if (!qtyAffected.gt(0)) throw AppError.rule('INV_QTY_POSITIVE', 'qtyAffected must be positive');
      const r = revalue(before, amount, qtyAffected);
      await this.db.query(`UPDATE inv.item_cost SET avg_unit_cost = $2, updated_at = now() WHERE id = $1`, [
        cost.id,
        r.avg.toFixed(4),
      ]);
      const row = await insertRow(
        this.db,
        'inv.cost_revaluation',
        {
          itemType: v.skuId ? 'sku' : 'material',
          skuId: v.skuId ?? null,
          materialId: v.materialId ?? null,
          legalEntityId: le.id,
          sourceType: v.sourceType,
          sourceId: v.sourceId,
          amount: amount.toFixed(4),
          qtyAffected: qtyAffected.toFixed(3),
          qtyOnHand: before.basis.toFixed(3),
          amountToStock: r.toStock.toFixed(4),
          amountToCogs: r.toCogs.toFixed(4),
          avgCostBefore: before.avg.toFixed(4),
          avgCostAfter: r.avg.toFixed(4),
          currency: cost.currency,
          postedBy: RequestContext.userId(),
        },
        { standard: false },
      );
      return toApi(row);
    });
  }
  /** Alias used by LGX (`revalue`). */
  revalue(v: Parameters<StockService['applyLandedCost']>[0]) {
    return this.applyLandedCost(v);
  }

  private async lockBalance(
    m: { skuId?: string | null; materialId?: string | null },
    locationId: string,
    binId: string,
    status: StockStatus,
    ownerId: string,
  ): Promise<BalanceRow> {
    const itemType = m.skuId ? 'sku' : 'material';
    await this.db.query(
      `INSERT INTO inv.stock_balance (id, item_type, sku_id, material_id, location_id, bin_id, stock_status, owner_legal_entity_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (item_type, (coalesce(sku_id, material_id)), location_id, bin_id, stock_status, owner_legal_entity_id) DO NOTHING`,
      [uuidv7(), itemType, m.skuId ?? null, m.materialId ?? null, locationId, binId, status, ownerId],
    );
    return (await this.db.one<BalanceRow>(
      `SELECT * FROM inv.stock_balance WHERE item_type = $1 AND coalesce(sku_id, material_id) = $2 AND location_id = $3
         AND bin_id = $4 AND stock_status = $5 AND owner_legal_entity_id = $6 FOR UPDATE`,
      [itemType, m.skuId ?? m.materialId, locationId, binId, status, ownerId],
    ))!;
  }

  private async lockCost(
    m: { skuId?: string | null; materialId?: string | null },
    le: LegalEntityInfo,
  ): Promise<CostRow> {
    const itemType = m.skuId ? 'sku' : 'material';
    await this.db.query(
      `INSERT INTO inv.item_cost (id, item_type, sku_id, material_id, legal_entity_id, currency) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (item_type, (coalesce(sku_id, material_id)), legal_entity_id) DO NOTHING`,
      [uuidv7(), itemType, m.skuId ?? null, m.materialId ?? null, le.id, le.functionalCurrency],
    );
    return (await this.db.one<CostRow>(
      `SELECT * FROM inv.item_cost WHERE item_type = $1 AND coalesce(sku_id, material_id) = $2 AND legal_entity_id = $3 FOR UPDATE`,
      [itemType, m.skuId ?? m.materialId, le.id],
    ))!;
  }

  private async uoms(input: MovementInput[]): Promise<Map<string, string>> {
    const ids = [...new Set(input.flatMap((m) => (m.materialId ? [m.materialId] : [])))];
    const out = new Map<string, string>();
    if (ids.length)
      for (const m of (await this.materials.materialInfo(ids)) as { id: string; baseUom: string }[])
        out.set(m.id, m.baseUom);
    return out;
  }

  private async today(tz: string): Promise<string> {
    const r = await this.db.one<{ d: string }>(`SELECT (now() AT TIME ZONE $1)::date::text AS d`, [tz]);
    return r!.d;
  }

  async avgCost(item: { skuId?: string | null; materialId?: string | null }, legalEntityId: string) {
    const r = await this.db.one<{ avg_unit_cost: string }>(
      `SELECT avg_unit_cost FROM inv.item_cost WHERE coalesce(sku_id, material_id) = $1 AND legal_entity_id = $2`,
      [item.skuId ?? item.materialId, legalEntityId],
    );
    return r?.avg_unit_cost ?? '0.0000';
  }

  // =====================================================================================================
  // Reservations (online orders at payment success, transfers at picking)
  // =====================================================================================================

  async reserve(v: ReserveInput) {
    if (!Number.isInteger(v.qty) || v.qty <= 0)
      throw AppError.rule('INV_QTY_POSITIVE', 'Quantity must be positive');
    return this.db.tx(async () => {
      const existing = await this.db.one<ReservationRow>(
        `SELECT * FROM inv.reservation WHERE source_type = $1 AND source_id = $2 AND status = 'active' FOR UPDATE`,
        [v.sourceType, v.sourceId],
      );
      if (existing) {
        if (existing.sku_id === v.skuId && existing.location_id === v.locationId && existing.qty === v.qty)
          return toApi(existing);
        throw AppError.conflict(
          'INV_RESERVATION_EXISTS',
          'An active reservation already exists for this source',
        );
      }
      const rows = await this.db.query<BalanceRow>(
        `SELECT * FROM inv.stock_balance WHERE sku_id = $1 AND location_id = $2 AND stock_status = 'available'
         ORDER BY id FOR UPDATE`,
        [v.skuId, v.locationId],
      );
      const plan = allocate(
        rows.map((r) => ({ id: r.id, free: Number(r.qty_on_hand) - Number(r.qty_reserved) })),
        v.qty,
      );
      if (!plan)
        throw AppError.rule('INV_INSUFFICIENT_STOCK', 'Not enough free stock to reserve', {
          skuId: v.skuId,
          locationId: v.locationId,
          requested: v.qty,
        });
      let expiresAt = v.expiresAt;
      if (expiresAt === undefined) {
        const ttl = Number(await this.setting('reservation_default_ttl_minutes', 2880));
        expiresAt = new Date(Date.now() + ttl * 60_000);
      }
      const res = await insertRow<ReservationRow>(this.db, 'inv.reservation', {
        skuId: v.skuId,
        locationId: v.locationId,
        qty: v.qty,
        sourceType: v.sourceType,
        sourceId: v.sourceId,
        expiresAt,
      });
      for (const a of plan) {
        await this.db.query(
          `INSERT INTO inv.reservation_allocation (reservation_id, balance_id, qty) VALUES ($1,$2,$3)`,
          [res.id, a.id, a.qty],
        );
        await this.db.query(`UPDATE inv.stock_balance SET qty_reserved = qty_reserved + $2 WHERE id = $1`, [
          a.id,
          a.qty,
        ]);
      }
      return toApi(res);
    });
  }

  private async lockReservation(ref: string | { sourceType: string; sourceId: string }) {
    const r =
      typeof ref === 'string'
        ? await this.db.one<ReservationRow>(`SELECT * FROM inv.reservation WHERE id = $1 FOR UPDATE`, [ref])
        : await this.db.one<ReservationRow>(
            `SELECT * FROM inv.reservation WHERE source_type = $1 AND source_id = $2 AND status = 'active' FOR UPDATE`,
            [ref.sourceType, ref.sourceId],
          );
    if (!r) throw AppError.notFound('Reservation', typeof ref === 'string' ? ref : ref.sourceId);
    return r;
  }

  /** Give back what is still allocated and close the reservation with the given status. */
  private async unallocate(resId: string): Promise<{ balance: BalanceRow; qty: number }[]> {
    const allocs = await this.db.query<BalanceRow & { alloc_qty: number }>(
      `SELECT b.*, a.qty AS alloc_qty FROM inv.reservation_allocation a JOIN inv.stock_balance b ON b.id = a.balance_id
       WHERE a.reservation_id = $1 ORDER BY b.id FOR UPDATE OF b`,
      [resId],
    );
    for (const a of allocs)
      await this.db.query(`UPDATE inv.stock_balance SET qty_reserved = qty_reserved - $2 WHERE id = $1`, [
        a.id,
        a.alloc_qty,
      ]);
    await this.db.query(`DELETE FROM inv.reservation_allocation WHERE reservation_id = $1`, [resId]);
    return allocs.map((a) => ({ balance: a, qty: a.alloc_qty }));
  }

  async release(
    ref: string | { sourceType: string; sourceId: string },
    status: 'released' | 'expired' = 'released',
  ) {
    return this.db.tx(async () => {
      const r = await this.lockReservation(ref);
      if (r.status !== 'active') return toApi(r);
      await this.unallocate(r.id);
      const row = await updateRow(this.db, 'inv.reservation', r.id, { status, closedAt: new Date() });
      return toApi(row);
    });
  }

  /**
   * Consume a reservation: the reserved units leave as negative `available` movements of the given type from the
   * bins that held them. A smaller qty consumes part and releases the rest. Returns the posted movements; the
   * caller posts any matching inbound leg (e.g. + in_transit for a transfer) in the same transaction.
   */
  async consume(
    ref: string | { sourceType: string; sourceId: string },
    v: {
      movementType: MovementType;
      sourceType: string;
      sourceId: string;
      sourceLineId?: string | null;
      qty?: number;
      businessDate?: string;
    },
  ): Promise<PostedMovement[]> {
    return this.db.tx(async () => {
      const r = await this.lockReservation(ref);
      if (r.status !== 'active')
        throw AppError.conflict('INV_RESERVATION_NOT_ACTIVE', `Reservation is ${r.status}`);
      const qty = v.qty ?? r.qty;
      if (!Number.isInteger(qty) || qty < 0 || qty > r.qty)
        throw AppError.rule('INV_CONSUME_QTY', `Consume quantity must be between 0 and ${r.qty}`);
      const allocs = await this.unallocate(r.id);
      let left = qty;
      const moves: MovementInput[] = [];
      for (const a of allocs) {
        if (left <= 0) break;
        const take = Math.min(left, a.qty);
        left -= take;
        moves.push({
          movementType: v.movementType,
          skuId: r.sku_id,
          locationId: r.location_id,
          binId: a.balance.bin_id,
          stockStatus: 'available',
          ownerLegalEntityId: a.balance.owner_legal_entity_id,
          qty: -take,
          sourceType: v.sourceType,
          sourceId: v.sourceId,
          sourceLineId: v.sourceLineId ?? null,
          businessDate: v.businessDate,
        });
      }
      await updateRow(this.db, 'inv.reservation', r.id, {
        status: 'consumed',
        qtyConsumed: qty,
        closedAt: new Date(),
      });
      return this.postMovements(moves);
    });
  }

  /** Job: expire reservations past their expiry. */
  async expireReservations(): Promise<number> {
    const due = await this.db.query<{ id: string }>(
      `SELECT id FROM inv.reservation WHERE status = 'active' AND expires_at < now() ORDER BY expires_at LIMIT 500`,
    );
    for (const d of due) await this.release(d.id, 'expired');
    return due.length;
  }

  getReservation(ref: string | { sourceType: string; sourceId: string }) {
    return this.db.tx(async () => toApi(await this.lockReservation(ref)));
  }

  // =====================================================================================================
  // Queries
  // =====================================================================================================

  async balances(q: z.infer<typeof S.StockQuery>) {
    const params: unknown[] = [];
    const where: string[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (q.skuId) add('b.sku_id = ?', q.skuId);
    if (q.materialId) add('b.material_id = ?', q.materialId);
    if (q.styleId) {
      const style = (await this.styles.get(q.styleId)) as unknown as { skus?: { id: string }[] };
      add(
        'b.sku_id = ANY(?::uuid[])',
        (style.skus ?? []).map((s) => s.id),
      );
    }
    if (q.locationId) add('b.location_id = ?', q.locationId);
    if (q.status) add('b.stock_status = ?', q.status);
    if (q.ownerLegalEntityId) add('b.owner_legal_entity_id = ?', q.ownerLegalEntityId);
    if (!q.includeZero) where.push('b.qty_on_hand <> 0');
    const f = await this.access.scopeFilter('inv.stock.view');
    where.push(scopeSql(f, 'b.owner_legal_entity_id', 'b.location_id', params));
    params.push(q.limit);
    const rows = await this.db.query(
      `SELECT b.*, b.qty_on_hand - b.qty_reserved AS qty_free, sb.code AS bin_code
       FROM inv.stock_balance b JOIN inv.storage_bin sb ON sb.id = b.bin_id
       WHERE ${where.join(' AND ')} ORDER BY b.location_id, b.sku_id, b.material_id, sb.code, b.stock_status LIMIT $${params.length}`,
      params,
    );
    return toApiAll(rows);
  }

  async movements(q: z.infer<typeof S.MovementQuery>) {
    const params: unknown[] = [];
    const where: string[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (q.skuId) add('m.sku_id = ?', q.skuId);
    if (q.materialId) add('m.material_id = ?', q.materialId);
    if (q.locationId) add('m.location_id = ?', q.locationId);
    if (q.sourceType) add('m.source_type = ?', q.sourceType);
    if (q.sourceId) add('m.source_id = ?', q.sourceId);
    const f = await this.access.scopeFilter('inv.stock.view');
    where.push(scopeSql(f, 'm.owner_legal_entity_id', 'm.location_id', params));
    params.push(q.limit);
    const rows = await this.db.query(
      `SELECT m.*, m.movement_no::text AS movement_no FROM inv.stock_movement m WHERE ${where.join(' AND ')}
       ORDER BY m.movement_no DESC LIMIT $${params.length}`,
      params,
    );
    return toApiAll(rows);
  }

  /** On-hand quantity by status at a location for one item (all bins, all owners). Used by POS / RPL. */
  async onHand(skuId: string, locationId: string) {
    const rows = await this.db.query<{ stock_status: string; on_hand: string; reserved: string }>(
      `SELECT stock_status, sum(qty_on_hand)::text AS on_hand, sum(qty_reserved)::text AS reserved
       FROM inv.stock_balance WHERE sku_id = $1 AND location_id = $2 GROUP BY stock_status`,
      [skuId, locationId],
    );
    const by = (s: string) => rows.find((r) => r.stock_status === s);
    const available = Number(by('available')?.on_hand ?? 0);
    const reserved = Number(by('available')?.reserved ?? 0);
    return {
      skuId,
      locationId,
      available,
      reserved,
      free: available - reserved,
      quarantine: Number(by('quarantine')?.on_hand ?? 0),
      damaged: Number(by('damaged')?.on_hand ?? 0),
      inTransit: Number(by('in_transit')?.on_hand ?? 0),
    };
  }

  /**
   * Bulk stock positions for planning (RPL replenishment, similar items): per SKU and location, available on hand,
   * reserved and in transit (all bins and owners). Locations default to every location holding the SKUs.
   */
  async positions(skuIds: string[], locationIds?: string[]) {
    if (!skuIds.length) return [];
    const rows = await this.db.query<{
      sku_id: string;
      location_id: string;
      available: string;
      reserved: string;
      in_transit: string;
    }>(
      `SELECT sku_id, location_id,
         coalesce(sum(qty_on_hand) FILTER (WHERE stock_status = 'available'), 0)::text AS available,
         coalesce(sum(qty_reserved) FILTER (WHERE stock_status = 'available'), 0)::text AS reserved,
         coalesce(sum(qty_on_hand) FILTER (WHERE stock_status = 'in_transit'), 0)::text AS in_transit
       FROM inv.stock_balance WHERE sku_id = ANY($1::uuid[]) AND ($2::uuid[] IS NULL OR location_id = ANY($2::uuid[]))
       GROUP BY sku_id, location_id`,
      [skuIds, locationIds ?? null],
    );
    return rows.map((r) => ({
      skuId: r.sku_id,
      locationId: r.location_id,
      available: Number(r.available),
      reserved: Number(r.reserved),
      free: Number(r.available) - Number(r.reserved),
      inTransit: Number(r.in_transit),
    }));
  }

  /**
   * Group stock enquiry (AC-30, DQ 8.8): one SKU at every store and warehouse of stock-holding entities.
   * Store staff see all locations, regardless of their own location scope.
   */
  async groupEnquiry(q: z.infer<typeof S.GroupEnquiryQuery>) {
    if (!(await this.access.canAnywhere('inv.stock.group_enquiry')))
      throw AppError.forbidden('FORBIDDEN', 'Missing permission inv.stock.group_enquiry');
    const sku = q.sku
      ? (await this.styles.skuInfo([q.sku]))[0]
      : ((await this.styles.skuByBarcode(q.barcode!)) as Record<string, unknown> | undefined);
    if (!sku) throw AppError.notFound('SKU', q.sku);
    const skuId = sku.id as string;
    const locs = (
      (await this.org.listLocations()) as unknown as (LocationInfo & { name: string; city: string | null })[]
    ).filter((l) => (l.type === 'store' || l.type === 'warehouse') && l.status === 'active');
    const holders = new Set<string>();
    for (const le of new Set(locs.map((l) => l.legalEntityId)))
      if ((await this.org.legalEntity(le)).holdsStock) holders.add(le);
    const rows = await this.db.query<{
      location_id: string;
      stock_status: string;
      on_hand: string;
      reserved: string;
    }>(
      `SELECT location_id, stock_status, sum(qty_on_hand)::text AS on_hand, sum(qty_reserved)::text AS reserved
       FROM inv.stock_balance WHERE sku_id = $1 GROUP BY location_id, stock_status`,
      [skuId],
    );
    const get = (loc: string, s: string) => rows.find((r) => r.location_id === loc && r.stock_status === s);
    const locations = locs
      .filter((l) => holders.has(l.legalEntityId))
      .map((l) => {
        const av = get(l.id, 'available');
        const available = Number(av?.on_hand ?? 0);
        const reserved = Number(av?.reserved ?? 0);
        return {
          locationId: l.id,
          code: l.code,
          name: l.name,
          type: l.type,
          city: l.city,
          available,
          reserved,
          free: available - reserved,
          damaged: Number(get(l.id, 'damaged')?.on_hand ?? 0),
          inTransit: Number(get(l.id, 'in_transit')?.on_hand ?? 0),
        };
      })
      .sort((a, b) =>
        a.type === b.type ? b.free - a.free || a.code.localeCompare(b.code) : a.type === 'warehouse' ? -1 : 1,
      );
    return {
      sku,
      totalFree: locations.reduce((s, l) => s + l.free, 0),
      locations,
    };
  }

  /**
   * Online availability (AC-34, DQ 7.4): Σ free available stock at online-fulfilment locations minus the buffer,
   * floored at 0. Buffer = most specific active rule: SKU, then style, then category, then global (default 2).
   */
  async availableToSell(
    skuIds: string[],
  ): Promise<{ skuId: string; available: number; buffer: number; free: number }[]> {
    if (!skuIds.length) return [];
    const locs = ((await this.org.listLocations()) as unknown as LocationInfo[])
      .filter((l) => l.isOnlineFulfilment && l.status === 'active')
      .map((l) => l.id);
    const free = await this.db.query<{ sku_id: string; free: string }>(
      `SELECT sku_id, sum(qty_on_hand - qty_reserved)::text AS free FROM inv.stock_balance
       WHERE sku_id = ANY($1::uuid[]) AND location_id = ANY($2::uuid[]) AND stock_status = 'available' GROUP BY sku_id`,
      [skuIds, locs],
    );
    const info = (await this.styles.skuInfo(skuIds)) as { id: string; styleId: string; categoryId: string }[];
    const rules = await this.db.query<{
      scope_type: string;
      scope_id: string | null;
      online_buffer_qty: number;
    }>(
      `SELECT DISTINCT ON (scope_type, coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid)) scope_type, scope_id, online_buffer_qty
       FROM inv.availability_rule WHERE valid_from <= now()
       ORDER BY scope_type, coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid), valid_from DESC, created_at DESC`,
    );
    const rule = (t: string, id: string | null) =>
      rules.find((r) => r.scope_type === t && (t === 'global' || r.scope_id === id))?.online_buffer_qty;
    return skuIds.map((skuId) => {
      const i = info.find((x) => x.id === skuId);
      const buffer =
        rule('sku', skuId) ??
        (i ? (rule('style', i.styleId) ?? rule('category', i.categoryId)) : undefined) ??
        rule('global', null) ??
        2;
      const f = Number(free.find((x) => x.sku_id === skuId)?.free ?? 0);
      return { skuId, available: onlineAvailable(f, buffer), buffer, free: f };
    });
  }

  async availabilityRules() {
    return toApiAll(
      await this.db.query(
        `SELECT * FROM inv.availability_rule ORDER BY scope_type, scope_id, valid_from DESC`,
      ),
    );
  }

  async createAvailabilityRule(v: z.infer<typeof S.AvailabilityRuleIn>) {
    return this.db.tx(async () => {
      const row = await insertRow<{ id: string }>(this.db, 'inv.availability_rule', {
        scopeType: v.scopeType,
        scopeId: v.scopeId ?? null,
        onlineBufferQty: v.onlineBufferQty,
        validFrom: v.validFrom ? new Date(v.validFrom) : new Date(),
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'inv.availability_rule',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  /** Stock value by entity (weighted average × quantity). */
  async itemCosts(legalEntityId?: string) {
    return toApiAll(
      await this.db.query(
        `SELECT c.*, round(c.avg_unit_cost * c.qty_basis, 4) AS stock_value FROM inv.item_cost c
         WHERE ($1::uuid IS NULL OR c.legal_entity_id = $1) AND c.qty_basis <> 0 ORDER BY c.legal_entity_id, c.updated_at DESC LIMIT 2000`,
        [legalEntityId ?? null],
      ),
    );
  }

  async setting(key: string, fallback: number): Promise<number> {
    const r = await this.db.one<{ value: unknown }>(`SELECT value FROM inv.setting WHERE key = $1`, [key]);
    const n = Number(r?.value);
    return Number.isFinite(n) ? n : fallback;
  }

  /** Categories under (and including) the given ones; used for section counts. */
  async categoryTree(ids: string[]): Promise<Set<string>> {
    const all = (await this.range.categories()) as { id: string; parentId: string | null }[];
    const out = new Set(ids);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of all)
        if (c.parentId && out.has(c.parentId) && !out.has(c.id)) {
          out.add(c.id);
          grew = true;
        }
    }
    return out;
  }

  async skuInfo(ids: string[]) {
    return (await this.styles.skuInfo(ids)) as { id: string; categoryId: string; skuCode: string }[];
  }

  async skuByBarcode(value: string): Promise<string> {
    const r = (await this.styles.skuByBarcode(value)) as { id: string } | undefined;
    if (!r) throw AppError.notFound('Barcode', value);
    return r.id;
  }

  /** Highest posted ledger position (count snapshots). */
  async ledgerPosition(): Promise<string> {
    const r = await this.db.one<{ n: string }>(
      `SELECT coalesce(max(movement_no), 0)::text AS n FROM inv.stock_movement`,
    );
    return r!.n;
  }

  /** Net available movement for a SKU at a location/bin after a ledger position (counts). */
  async movementsSince(skuId: string, locationId: string, binId: string, after: string): Promise<number> {
    const r = await this.db.one<{ q: string }>(
      `SELECT coalesce(sum(qty), 0)::text AS q FROM inv.stock_movement
       WHERE sku_id = $1 AND location_id = $2 AND bin_id = $3 AND stock_status = 'available' AND movement_no > $4`,
      [skuId, locationId, binId, after],
    );
    return Number(r!.q);
  }
}
