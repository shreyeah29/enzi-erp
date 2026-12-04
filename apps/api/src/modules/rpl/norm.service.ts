import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { toApiAll } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { type LocationInfo, OrgService } from '../../platform/org/org.service.js';
import { StyleService } from '../pim/index.js';
import type * as S from './rpl.schemas.js';

export interface NormRow {
  id: string;
  location_id: string;
  sku_id: string;
  min_qty: number;
  max_qty: number;
  valid_from: string;
}

/**
 * Store stock norms (spec §4.10 (b), §5.13, DQ 9.1): min / max per store × SKU, maintained in bulk by style × size
 * grid and copyable between stores. Also the store → warehouse supply source used by runs and allocation plans.
 * [ASM OD-40] The merchandiser sets norms, entered as quantity grids.
 */
@Injectable()
export class NormService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(StyleService) private readonly styles: StyleService,
  ) {}

  private async store(id: string, perm: string): Promise<LocationInfo> {
    const loc = await this.org.location(id);
    if (loc.type !== 'store')
      throw AppError.rule('RPL_NOT_A_STORE', 'Norms and plans are kept for stores', { id });
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId: loc.id });
    return loc;
  }

  async list(q: z.infer<typeof S.NormQuery>) {
    let skuIds: string[] | null = q.skuId ? [q.skuId] : null;
    if (q.styleId) {
      const st = (await this.styles.get(q.styleId)) as unknown as { skus: { id: string }[] };
      skuIds = st.skus.map((k) => k.id);
    }
    const rows = await this.db.query(
      `SELECT * FROM rpl.stock_norm WHERE ($1::uuid IS NULL OR location_id = $1) AND ($2::uuid[] IS NULL OR sku_id = ANY($2::uuid[]))
       ORDER BY location_id, sku_id LIMIT $3`,
      [q.locationId ?? null, skuIds, q.limit],
    );
    return toApiAll(rows);
  }

  /** Expand SKU items and style × size grids into SKU-level min / max. */
  private async expand(v: S.NormUpsertIn) {
    const out = new Map<string, { minQty: number; maxQty: number }>();
    for (const g of v.grids) {
      const st = (await this.styles.get(g.styleId)) as unknown as {
        skus: { id: string; sizeCode: string; styleColourId: string }[];
      };
      for (const s of g.sizes) {
        const skus = st.skus.filter(
          (k) => k.sizeCode === s.sizeCode && (!g.styleColourId || k.styleColourId === g.styleColourId),
        );
        if (!skus.length)
          throw AppError.rule('RPL_SIZE_NOT_FOUND', 'No SKU for this style and size', {
            styleId: g.styleId,
            sizeCode: s.sizeCode,
          });
        for (const k of skus) out.set(k.id, { minQty: s.minQty, maxQty: s.maxQty });
      }
    }
    if (v.items.length) {
      const known = (await this.styles.skuInfo(v.items.map((i) => i.skuId))) as { id: string }[];
      for (const i of v.items) {
        if (!known.some((k) => k.id === i.skuId)) throw AppError.notFound('SKU', i.skuId);
        out.set(i.skuId, { minQty: i.minQty, maxQty: i.maxQty });
      }
    }
    return out;
  }

  /** Bulk upsert (spec §8.2 `/stock-norms`). Returns the number of store × SKU norms written. */
  async upsert(v: S.NormUpsertIn) {
    const locs: LocationInfo[] = [];
    for (const id of new Set(v.locationIds)) locs.push(await this.store(id, 'rpl.norm.manage'));
    const values = await this.expand(v);
    return this.db.tx(async () => {
      let written = 0;
      for (const loc of locs) {
        const before = await this.db.query<NormRow>(
          `SELECT * FROM rpl.stock_norm WHERE location_id = $1 AND sku_id = ANY($2::uuid[])`,
          [loc.id, [...values.keys()]],
        );
        for (const [skuId, n] of values) await this.write(loc.id, skuId, n, v.validFrom);
        written += values.size;
        await this.audit.record({
          action: 'update',
          subjectType: 'rpl.stock_norm',
          subjectId: loc.id,
          before: { norms: toApiAll(before as unknown as Record<string, unknown>[]) },
          after: {
            norms: [...values].map(([skuId, n]) => ({ skuId, ...n })),
            validFrom: v.validFrom ?? null,
          },
        });
      }
      return { written, locations: locs.length, skus: values.size };
    });
  }

  private async write(
    locationId: string,
    skuId: string,
    n: { minQty: number; maxQty: number },
    validFrom?: string,
  ) {
    const uid = RequestContext.userId();
    await this.db.query(
      `INSERT INTO rpl.stock_norm (id, location_id, sku_id, min_qty, max_qty, valid_from, set_by, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,coalesce($6::date, current_date),$7,$7,$7)
       ON CONFLICT (location_id, sku_id) DO UPDATE SET min_qty = EXCLUDED.min_qty, max_qty = EXCLUDED.max_qty,
         valid_from = EXCLUDED.valid_from, set_by = EXCLUDED.set_by, updated_by = EXCLUDED.updated_by,
         updated_at = now(), row_version = rpl.stock_norm.row_version + 1`,
      [uuidv7(), locationId, skuId, n.minQty, n.maxQty, validFrom ?? null, uid],
    );
  }

  /** Copy norms from one store to others (§4.10 (b) "copyable between stores"). */
  async copy(v: z.infer<typeof S.NormCopyIn>) {
    await this.store(v.fromLocationId, 'rpl.view');
    const targets: LocationInfo[] = [];
    for (const id of new Set(v.toLocationIds)) {
      if (id === v.fromLocationId)
        throw AppError.badRequest('RPL_COPY_SAME', 'Cannot copy norms onto the same store');
      targets.push(await this.store(id, 'rpl.norm.manage'));
    }
    const src = await this.db.query<NormRow>(`SELECT * FROM rpl.stock_norm WHERE location_id = $1`, [
      v.fromLocationId,
    ]);
    return this.db.tx(async () => {
      let written = 0;
      for (const t of targets) {
        const existing = new Set(
          (
            await this.db.query<{ sku_id: string }>(
              `SELECT sku_id FROM rpl.stock_norm WHERE location_id = $1`,
              [t.id],
            )
          ).map((r) => r.sku_id),
        );
        let n = 0;
        for (const r of src) {
          if (existing.has(r.sku_id) && !v.overwrite) continue;
          await this.write(t.id, r.sku_id, { minQty: r.min_qty, maxQty: r.max_qty });
          n++;
        }
        written += n;
        await this.audit.record({
          action: 'update',
          subjectType: 'rpl.stock_norm',
          subjectId: t.id,
          after: { copiedFrom: v.fromLocationId, written: n, overwrite: v.overwrite },
        });
      }
      return { written };
    });
  }

  async remove(id: string) {
    return this.db.tx(async () => {
      const row = await this.db.one<NormRow>(`SELECT * FROM rpl.stock_norm WHERE id = $1 FOR UPDATE`, [id]);
      if (!row) throw AppError.notFound('Stock norm', id);
      await this.store(row.location_id, 'rpl.norm.manage');
      await this.db.query(`DELETE FROM rpl.stock_norm WHERE id = $1`, [id]);
      await this.audit.record({
        action: 'delete',
        subjectType: 'rpl.stock_norm',
        subjectId: id,
        before: row,
      });
      return { deleted: true };
    });
  }

  /** Norms in force at the given stores (valid_from on or before the date). */
  async normsFor(locationIds: string[], asOf: string) {
    return this.db.query<NormRow>(
      `SELECT * FROM rpl.stock_norm WHERE location_id = ANY($1::uuid[]) AND valid_from <= $2 ORDER BY location_id, sku_id`,
      [locationIds, asOf],
    );
  }

  /** Stores that have norms. */
  async storesWithNorms(): Promise<string[]> {
    return (
      await this.db.query<{ location_id: string }>(`SELECT DISTINCT location_id FROM rpl.stock_norm`)
    ).map((r) => r.location_id);
  }

  // ---------- supply source ----------
  listSources() {
    return this.db.query(`SELECT * FROM rpl.store_source ORDER BY store_location_id`).then(toApiAll);
  }

  async setSource(v: z.infer<typeof S.StoreSourceIn>) {
    const store = await this.store(v.storeLocationId, 'rpl.norm.manage');
    const src = await this.org.location(v.sourceLocationId);
    if (src.type !== 'warehouse')
      throw AppError.rule('RPL_SOURCE_NOT_WAREHOUSE', 'Stores are replenished from a warehouse');
    if (src.legalEntityId !== store.legalEntityId)
      throw AppError.rule('RPL_SOURCE_CROSS_ENTITY', 'The warehouse must belong to the store’s legal entity');
    return this.db.tx(async () => {
      const uid = RequestContext.userId();
      await this.db.query(
        `INSERT INTO rpl.store_source (id, store_location_id, source_location_id, created_by, updated_by) VALUES ($1,$2,$3,$4,$4)
         ON CONFLICT (store_location_id) DO UPDATE SET source_location_id = EXCLUDED.source_location_id,
           updated_by = EXCLUDED.updated_by, updated_at = now(), row_version = rpl.store_source.row_version + 1`,
        [uuidv7(), store.id, src.id, uid],
      );
      await this.audit.record({
        action: 'update',
        subjectType: 'rpl.store_source',
        subjectId: store.id,
        after: { sourceLocationId: src.id },
      });
      return { storeLocationId: store.id, sourceLocationId: src.id };
    });
  }

  /**
   * The warehouse that supplies a store: the configured source, else the only active warehouse of the store's legal
   * entity [ASM]. Null when it cannot be decided.
   */
  async sourceFor(storeId: string): Promise<string | null> {
    const r = await this.db.one<{ source_location_id: string }>(
      `SELECT source_location_id FROM rpl.store_source WHERE store_location_id = $1`,
      [storeId],
    );
    if (r) return r.source_location_id;
    const store = await this.org.location(storeId);
    const whs = (
      (await this.org.listLocations({
        type: 'warehouse',
        legalEntityId: store.legalEntityId,
      })) as unknown as LocationInfo[]
    ).filter((l) => l.status === 'active');
    return whs.length === 1 ? whs[0]!.id : null;
  }
}
