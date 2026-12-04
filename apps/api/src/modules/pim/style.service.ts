import { Inject, Injectable } from '@nestjs/common';
import { StateMachine, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { internalEan13, isValidEan13 } from './barcode.js';
import type * as S from './pim.schemas.js';

export type StyleStatus = 'draft' | 'in_development' | 'approved' | 'active' | 'discontinued';
type StyleAction = 'start_development' | 'approve' | 'activate' | 'discontinue' | 'reopen';

/** Style lifecycle, spec §5.5.3. */
export const styleLifecycle = new StateMachine<StyleStatus, StyleAction>('style', {
  start_development: { from: ['draft'], to: 'in_development' },
  approve: { from: ['in_development'], to: 'approved' },
  activate: { from: ['approved'], to: 'active' },
  discontinue: { from: ['active', 'in_development', 'approved', 'draft'], to: 'discontinued' },
  reopen: { from: ['discontinued'], to: 'active' },
});

interface StyleRow {
  id: string;
  style_code: string;
  size_scale_id: string;
  status: StyleStatus;
  referenced_at: Date | null;
  hsn_code_id: string | null;
  category_id: string;
}

@Injectable()
export class StyleService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
  ) {}

  // ---------- styles ----------
  async list(q: {
    search?: string;
    status?: string;
    seasonId?: string;
    categoryId?: string;
    limit?: number;
  }) {
    return toApiAll(
      await this.db.query(
        `SELECT s.*, c.code AS category_code, se.code AS season_code, sc.code AS size_scale_code, h.code AS hsn_code,
           (SELECT count(*)::int FROM pim.style_colour x WHERE x.style_id = s.id) AS colour_count
         FROM pim.style s JOIN pim.category c ON c.id = s.category_id JOIN pim.season se ON se.id = s.season_id
         JOIN pim.size_scale sc ON sc.id = s.size_scale_id LEFT JOIN tax.hsn_code h ON h.id = s.hsn_code_id
         WHERE ($1::text IS NULL OR s.style_code ILIKE $1 || '%' OR s.name % $1 OR s.name ILIKE '%' || $1 || '%')
           AND ($2::text IS NULL OR s.status = $2) AND ($3::uuid IS NULL OR s.season_id = $3)
           AND ($4::uuid IS NULL OR c.path <@ (SELECT path FROM pim.category WHERE id = $4))
         ORDER BY s.style_code LIMIT $5`,
        [q.search ?? null, q.status ?? null, q.seasonId ?? null, q.categoryId ?? null, q.limit ?? 200],
      ),
    );
  }

  async get(id: string) {
    const s = await this.db.one(
      `SELECT s.*, c.code AS category_code, sc.code AS size_scale_code, h.code AS hsn_code FROM pim.style s
       JOIN pim.category c ON c.id = s.category_id JOIN pim.size_scale sc ON sc.id = s.size_scale_id
       LEFT JOIN tax.hsn_code h ON h.id = s.hsn_code_id WHERE s.id = $1`,
      [id],
    );
    if (!s) throw AppError.notFound('Style', id);
    const colours = await this.db.query(
      `SELECT x.*, co.code AS colour_code, co.name AS colour_name FROM pim.style_colour x JOIN pim.colour co ON co.id = x.colour_id
       WHERE x.style_id = $1 ORDER BY x.code`,
      [id],
    );
    const skus = await this.db.query(
      `SELECT k.*, z.code AS size_code, z.sort_order, x.code AS style_colour_code,
         (SELECT value FROM pim.barcode b WHERE b.sku_id = k.id AND b.is_primary) AS primary_barcode
       FROM pim.sku k JOIN pim.style_colour x ON x.id = k.style_colour_id JOIN pim.size z ON z.id = k.size_id
       WHERE x.style_id = $1 ORDER BY x.code, z.sort_order`,
      [id],
    );
    const tech = await this.db.query(
      `SELECT t.id, t.code, t.name FROM pim.style_technology st JOIN pim.technology t ON t.id = st.technology_id WHERE st.style_id = $1 ORDER BY t.code`,
      [id],
    );
    return {
      ...toApi(s),
      allowedActions: styleLifecycle.allowedActions(s.status as StyleStatus),
      colours: toApiAll(colours),
      skus: toApiAll(skus),
      technologies: toApiAll(tech),
    };
  }

  private async assertLeafCategory(categoryId: string) {
    const c = await this.db.one<{ has_children: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pim.category ch WHERE ch.parent_id = c.id) AS has_children FROM pim.category c WHERE c.id = $1`,
      [categoryId],
    );
    if (!c) throw AppError.notFound('Category', categoryId);
    if (c.has_children)
      throw AppError.rule('CATEGORY_NOT_LEAF', 'Styles must be classified in a leaf category');
  }

  async create(v: z.infer<typeof S.StyleIn>) {
    await this.assertLeafCategory(v.categoryId);
    return this.db.tx(async () => {
      const { technologyIds, ...rest } = v;
      const row = await insertRow(this.db, 'pim.style', { ...rest, status: 'draft' });
      await this.setTechnologies(row.id as string, technologyIds);
      await this.audit.record({
        action: 'create',
        subjectType: 'pim.style',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async update(id: string, v: z.infer<typeof S.StylePatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await lockRow<StyleRow>(this.db, 'pim.style', id, 'Style');
      if (v.styleCode && v.styleCode !== before.style_code && before.referenced_at) {
        throw AppError.rule('PIM_STYLE_CODE_LOCKED', 'The style code cannot change once a PO references it');
      }
      if (v.sizeScaleId && v.sizeScaleId !== before.size_scale_id)
        await this.changeScale(before, v.sizeScaleId);
      if (v.categoryId) await this.assertLeafCategory(v.categoryId);
      if (before.status === 'active' && v.hsnCodeId === null)
        throw AppError.rule('PIM_HSN_REQUIRED', 'Active styles need an HSN code');
      const { technologyIds, ...rest } = v;
      const row = await updateRow(this.db, 'pim.style', id, rest, version);
      if (technologyIds) await this.setTechnologies(id, technologyIds);
      await this.audit.record({
        action: 'update',
        subjectType: 'pim.style',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  /** AC-04: the size scale is immutable once the style is referenced by a PO or any SKU has activity. */
  private async changeScale(style: StyleRow, newScaleId: string) {
    const active = await this.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pim.sku k JOIN pim.style_colour x ON x.id = k.style_colour_id WHERE x.style_id = $1 AND k.has_activity`,
      [style.id],
    );
    if (style.referenced_at || (active?.n ?? 0) > 0) {
      throw AppError.rule(
        'PIM_SCALE_LOCKED',
        'The size scale cannot change after a PO or stock exists for the style',
      );
    }
    // Unused SKUs of the old scale are drafts and may be removed; new ones are generated for the new scale.
    await this.db.query(
      `DELETE FROM pim.barcode WHERE sku_id IN (SELECT k.id FROM pim.sku k JOIN pim.style_colour x ON x.id = k.style_colour_id WHERE x.style_id = $1)`,
      [style.id],
    );
    await this.db.query(
      `DELETE FROM pim.sku WHERE style_colour_id IN (SELECT id FROM pim.style_colour WHERE style_id = $1)`,
      [style.id],
    );
    await this.db.query(`UPDATE pim.style SET size_scale_id = $2 WHERE id = $1`, [style.id, newScaleId]);
    const colours = await this.db.query<{ id: string }>(
      `SELECT id FROM pim.style_colour WHERE style_id = $1`,
      [style.id],
    );
    for (const c of colours) await this.generateSkus(c.id);
  }

  private async setTechnologies(styleId: string, ids: string[]) {
    await this.db.query(`DELETE FROM pim.style_technology WHERE style_id = $1`, [styleId]);
    for (const t of new Set(ids))
      await this.db.query(`INSERT INTO pim.style_technology (style_id, technology_id) VALUES ($1,$2)`, [
        styleId,
        t,
      ]);
  }

  // ---------- colours and SKUs ----------
  /** Add a colourway: generates one SKU per size of the style's scale, each with a primary barcode (AC-04). */
  async addColour(styleId: string, v: z.infer<typeof S.StyleColourIn>) {
    return this.db.tx(async () => {
      const style = await lockRow<StyleRow>(this.db, 'pim.style', styleId, 'Style');
      if (style.status === 'discontinued')
        throw AppError.rule('PIM_STYLE_DISCONTINUED', 'Style is discontinued');
      const colour = await this.db.one<{ code: string }>(
        `SELECT code FROM pim.colour WHERE id = $1 AND status = 'active'`,
        [v.colourId],
      );
      if (!colour) throw AppError.notFound('Colour', v.colourId);
      const sc = await insertRow(this.db, 'pim.style_colour', {
        styleId,
        colourId: v.colourId,
        code: `${style.style_code}-${colour.code}`,
        dropReleaseId: v.dropReleaseId,
      });
      const skus = await this.generateSkus(sc.id as string, v.unitWeightKg);
      await this.audit.record({
        action: 'create',
        subjectType: 'pim.style_colour',
        subjectId: sc.id as string,
        after: { ...sc, skus: skus.length },
      });
      return { ...toApi(sc), skus };
    });
  }

  /** Create any missing SKUs for a style colour (also used after sizes are added to a scale). */
  async generateSkus(styleColourId: string, unitWeightKg?: string) {
    const missing = await this.db.query<{ size_id: string; sku_code: string }>(
      `SELECT z.id AS size_id, x.code || '-' || z.code AS sku_code
       FROM pim.style_colour x JOIN pim.style s ON s.id = x.style_id JOIN pim.size z ON z.size_scale_id = s.size_scale_id
       WHERE x.id = $1 AND NOT EXISTS (SELECT 1 FROM pim.sku k WHERE k.style_colour_id = x.id AND k.size_id = z.id)
       ORDER BY z.sort_order`,
      [styleColourId],
    );
    const out = [];
    for (const m of missing) {
      const sku = await insertRow(this.db, 'pim.sku', {
        styleColourId,
        sizeId: m.size_id,
        skuCode: m.sku_code,
        unitWeightKg,
      });
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('pim.barcode_seq') AS n`);
      const value = internalEan13(Number(seq!.n));
      await insertRow(this.db, 'pim.barcode', {
        skuId: sku.id,
        value,
        symbology: 'EAN13',
        isPrimary: true,
        source: 'enzi_generated',
      });
      await this.outbox.publish('pim.sku.created', 'pim.sku', sku.id as string, {
        skuCode: m.sku_code,
        styleColourId,
        barcode: value,
      });
      out.push({ id: sku.id as string, skuCode: m.sku_code, barcode: value });
    }
    return out;
  }

  async updateSku(id: string, v: z.infer<typeof S.SkuPatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await getRow(this.db, 'pim.sku', id, 'SKU');
      const row = await updateRow(this.db, 'pim.sku', id, v, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'pim.sku',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  async addBarcode(skuId: string, v: z.infer<typeof S.BarcodeIn>) {
    if (v.symbology === 'EAN13' && !isValidEan13(v.value))
      throw AppError.rule('BARCODE_INVALID', 'EAN-13 check digit is wrong');
    return this.db.tx(async () => {
      await getRow(this.db, 'pim.sku', skuId, 'SKU');
      if (v.isPrimary)
        await this.db.query(`UPDATE pim.barcode SET is_primary = false WHERE sku_id = $1`, [skuId]);
      const row = await insertRow(this.db, 'pim.barcode', { skuId, ...v });
      await this.audit.record({
        action: 'create',
        subjectType: 'pim.barcode',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  // ---------- lifecycle ----------
  async transition(styleId: string, action: StyleAction) {
    return this.db.tx(async () => {
      const s = await lockRow<StyleRow>(this.db, 'pim.style', styleId, 'Style');
      const r = styleLifecycle.transition(s.status, action);
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      if (action === 'approve') {
        const n = await this.db.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM pim.style_colour WHERE style_id = $1 AND bulk_approved`,
          [styleId],
        );
        if (!n?.n)
          throw AppError.rule(
            'PIM_NO_BULK_APPROVED_COLOUR',
            'At least one colourway must be bulk-approved first',
          );
      }
      if (action === 'activate') {
        const missing = await this.completeness(styleId);
        if (missing.length)
          throw AppError.rule('PIM_STYLE_INCOMPLETE', 'The style is not ready to sell', { missing });
        await this.db.query(
          `UPDATE pim.style_colour SET status = 'active', updated_at = now() WHERE style_id = $1 AND bulk_approved AND status = 'draft'`,
          [styleId],
        );
      }
      const row = await updateRow(this.db, 'pim.style', styleId, { status: r.value });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'pim.style',
        subjectId: styleId,
        before: { status: s.status },
        after: { status: r.value },
      });
      await this.outbox.publish('pim.style.status_changed', 'pim.style', styleId, {
        from: s.status,
        to: r.value,
        styleCode: s.style_code,
      });
      return toApi(row);
    });
  }

  /** What blocks activation: HSN, retail price for today, barcodes and images per bulk-approved colourway (§5.5.3). */
  async completeness(styleId: string): Promise<string[]> {
    const s = await getRow<StyleRow>(this.db, 'pim.style', styleId, 'Style');
    const missing: string[] = [];
    if (!s.hsn_code_id) missing.push('hsn_code');
    const colours = await this.db.query<{ id: string; code: string }>(
      `SELECT id, code FROM pim.style_colour WHERE style_id = $1 AND bulk_approved`,
      [styleId],
    );
    if (!colours.length) missing.push('bulk_approved_colourway');
    for (const c of colours) {
      const price = await this.db.one(
        `SELECT 1 FROM pim.price_list_item i JOIN pim.price_list l ON l.id = i.price_list_id
         WHERE l.code = 'RETAIL_INR' AND (i.style_colour_id = $1 OR i.sku_id IN (SELECT id FROM pim.sku WHERE style_colour_id = $1))
           AND i.valid_from <= now() + interval '1 day' AND (i.valid_to IS NULL OR i.valid_to > now()) LIMIT 1`,
        [c.id],
      );
      if (!price) missing.push(`retail_price:${c.code}`);
      const noBarcode = await this.db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM pim.sku k WHERE k.style_colour_id = $1 AND NOT EXISTS (SELECT 1 FROM pim.barcode b WHERE b.sku_id = k.id)`,
        [c.id],
      );
      if (noBarcode?.n) missing.push(`barcodes:${c.code}`);
      if ((await this.files.countAttachments('pim.style_colour', c.id, 'product_image')) === 0)
        missing.push(`images:${c.code}`);
    }
    return missing;
  }

  // ---------- hooks for other modules (exposed through index.ts) ----------
  /** DEV sets this when both designer and founder approved the gating sample (DQ 2.6). */
  async setBulkApproved(styleColourId: string, approved: boolean, sampleId?: string | null) {
    return this.db.tx(async () => {
      const sc = await lockRow<{
        style_id: string;
        bulk_approved: boolean;
        first_po_approved_at: Date | null;
        code: string;
      }>(this.db, 'pim.style_colour', styleColourId, 'Style colour');
      if (!approved && sc.first_po_approved_at)
        throw AppError.rule(
          'PIM_BULK_APPROVAL_LOCKED',
          'Bulk approval cannot be revoked after the first PO is approved',
        );
      await updateRow(this.db, 'pim.style_colour', styleColourId, {
        bulkApproved: approved,
        bulkApprovedAt: approved ? new Date() : null,
        bulkApprovalSampleId: approved ? (sampleId ?? null) : null,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'pim.style_colour',
        subjectId: styleColourId,
        after: { bulkApproved: approved, sampleId },
      });
      if (approved) {
        const style = await lockRow<StyleRow>(this.db, 'pim.style', sc.style_id, 'Style');
        if (style.status === 'in_development') await this.transition(sc.style_id, 'approve');
      }
    });
  }

  /** Style colour header for other modules (DEV, SRC). 404 when missing. */
  async styleColour(id: string) {
    const r = await this.db.one<{
      id: string;
      style_id: string;
      code: string;
      status: string;
      bulk_approved: boolean;
      bulk_approval_sample_id: string | null;
      first_po_approved_at: Date | null;
      style_status: string;
    }>(
      `SELECT x.id, x.style_id, x.code, x.status, x.bulk_approved, x.bulk_approval_sample_id, x.first_po_approved_at,
         s.status AS style_status
       FROM pim.style_colour x JOIN pim.style s ON s.id = x.style_id WHERE x.id = $1`,
      [id],
    );
    if (!r) throw AppError.notFound('Style colour', id);
    return {
      id: r.id,
      styleId: r.style_id,
      code: r.code,
      status: r.status,
      styleStatus: r.style_status,
      bulkApproved: r.bulk_approved,
      bulkApprovalSampleId: r.bulk_approval_sample_id,
      firstPoApprovedAt: r.first_po_approved_at,
    };
  }

  /** Sizes of the style's size scale, in sort order (DEV measurement specs, QA measurement grids). */
  async styleSizes(styleId: string) {
    const s = await getRow<StyleRow>(this.db, 'pim.style', styleId, 'Style');
    const rows = await this.db.query<{ id: string; code: string; sort_order: number }>(
      `SELECT id, code, sort_order FROM pim.size WHERE size_scale_id = $1 ORDER BY sort_order`,
      [s.size_scale_id],
    );
    return rows.map((r) => ({ id: r.id, code: r.code, sortOrder: r.sort_order }));
  }

  async markStyleReferenced(styleId: string) {
    await this.db.query(`UPDATE pim.style SET referenced_at = coalesce(referenced_at, now()) WHERE id = $1`, [
      styleId,
    ]);
  }
  async markSkuActivity(skuIds: string[]) {
    if (skuIds.length)
      await this.db.query(
        `UPDATE pim.sku SET has_activity = true WHERE id = ANY($1::uuid[]) AND NOT has_activity`,
        [skuIds],
      );
  }
  async markFirstPoApproved(styleColourIds: string[]) {
    if (styleColourIds.length) {
      await this.db.query(
        `UPDATE pim.style_colour SET first_po_approved_at = coalesce(first_po_approved_at, now()) WHERE id = ANY($1::uuid[])`,
        [styleColourIds],
      );
    }
  }

  async similar(styleId: string) {
    return toApiAll(
      await this.db.query(
        `SELECT s.id, s.style_code, s.name, ss.rank FROM pim.similar_style ss JOIN pim.style s ON s.id = ss.similar_style_id
         WHERE ss.style_id = $1 ORDER BY ss.rank`,
        [styleId],
      ),
    );
  }

  async setSimilar(styleId: string, ids: string[]) {
    return this.db.tx(async () => {
      await this.db.query(`DELETE FROM pim.similar_style WHERE style_id = $1`, [styleId]);
      for (const [i, id] of ids.entries()) {
        await this.db.query(
          `INSERT INTO pim.similar_style (style_id, similar_style_id, rank) VALUES ($1,$2,$3)`,
          [styleId, id, i + 1],
        );
      }
      await this.audit.record({
        action: 'update',
        subjectType: 'pim.style',
        subjectId: styleId,
        after: { similar: ids },
      });
      return this.similar(styleId);
    });
  }

  /** SKU matrix (style × colour × size) and data-completeness report (spec §4.2 (e)). */
  async skuMatrix(q: { seasonId?: string }) {
    return toApiAll(
      await this.db.query(
        `SELECT s.style_code, s.name, s.status AS style_status, x.code AS style_colour_code, z.code AS size_code, k.sku_code, k.status AS sku_status,
           (SELECT value FROM pim.barcode b WHERE b.sku_id = k.id AND b.is_primary) AS barcode, k.unit_weight_kg
         FROM pim.sku k JOIN pim.style_colour x ON x.id = k.style_colour_id JOIN pim.style s ON s.id = x.style_id JOIN pim.size z ON z.id = k.size_id
         WHERE ($1::uuid IS NULL OR s.season_id = $1) ORDER BY s.style_code, x.code, z.sort_order LIMIT 20000`,
        [q.seasonId ?? null],
      ),
    );
  }

  async completenessReport() {
    const styles = await this.db.query<{ id: string; style_code: string; name: string; status: string }>(
      `SELECT id, style_code, name, status FROM pim.style WHERE status IN ('in_development','approved','active') ORDER BY style_code LIMIT 2000`,
    );
    const out = [];
    for (const s of styles)
      out.push({
        styleId: s.id,
        styleCode: s.style_code,
        name: s.name,
        status: s.status,
        missing: await this.completeness(s.id),
      });
    return out.filter((r) => r.missing.length);
  }

  async skuInfo(skuIds: string[]) {
    return toApiAll(
      await this.db.query(
        `SELECT k.id, k.sku_code, k.status, k.unit_weight_kg, x.id AS style_colour_id, x.code AS style_colour_code, x.bulk_approved,
           s.id AS style_id, s.style_code, s.name AS style_name, s.status AS style_status, s.hsn_code_id, h.code AS hsn_code, z.code AS size_code,
           co.code AS colour_code, co.name AS colour_name, s.category_id,
           (SELECT value FROM pim.barcode b WHERE b.sku_id = k.id AND b.is_primary) AS barcode
         FROM pim.sku k JOIN pim.style_colour x ON x.id = k.style_colour_id JOIN pim.style s ON s.id = x.style_id
         JOIN pim.size z ON z.id = k.size_id JOIN pim.colour co ON co.id = x.colour_id LEFT JOIN tax.hsn_code h ON h.id = s.hsn_code_id
         WHERE k.id = ANY($1::uuid[])`,
        [skuIds],
      ),
    );
  }

  /** Active SKUs of one size code in a category subtree (RPL similar-item fallback, OD-47). */
  async skusByCategoryAndSize(categoryId: string, sizeCode: string, limit = 200) {
    return toApiAll<{ id: string; skuCode: string; styleId: string; styleCode: string; styleName: string }>(
      await this.db.query(
        `SELECT k.id, k.sku_code, s.id AS style_id, s.style_code, s.name AS style_name, co.code AS colour_code, z.code AS size_code
         FROM pim.sku k JOIN pim.style_colour x ON x.id = k.style_colour_id JOIN pim.style s ON s.id = x.style_id
         JOIN pim.size z ON z.id = k.size_id JOIN pim.colour co ON co.id = x.colour_id JOIN pim.category c ON c.id = s.category_id
         WHERE c.path <@ (SELECT path FROM pim.category WHERE id = $1) AND z.code = $2 AND k.status = 'active'
         ORDER BY s.style_code, co.code LIMIT $3`,
        [categoryId, sizeCode, limit],
      ),
    );
  }

  /** Style colours with their bulk approval and SKUs per size (used by SRC for PO size-matrix entry, AC-07). */
  async styleColourInfo(styleColourIds: string[]) {
    const cols = await this.db.query<{ id: string }>(
      `SELECT x.id, x.code, x.style_id, x.bulk_approved, x.status, x.first_po_approved_at, s.style_code, s.name AS style_name,
         s.status AS style_status, co.code AS colour_code, co.name AS colour_name
       FROM pim.style_colour x JOIN pim.style s ON s.id = x.style_id JOIN pim.colour co ON co.id = x.colour_id
       WHERE x.id = ANY($1::uuid[])`,
      [styleColourIds],
    );
    const skus = await this.db.query<{ style_colour_id: string }>(
      `SELECT k.id, k.style_colour_id, k.sku_code, k.status, k.size_id, z.code AS size_code, z.sort_order
       FROM pim.sku k JOIN pim.size z ON z.id = k.size_id WHERE k.style_colour_id = ANY($1::uuid[]) ORDER BY z.sort_order`,
      [styleColourIds],
    );
    return cols.map((c) => ({
      ...toApi<{
        id: string;
        code: string;
        styleId: string;
        bulkApproved: boolean;
        status: string;
        firstPoApprovedAt: string | null;
        styleCode: string;
        styleName: string;
        styleStatus: string;
        colourCode: string;
        colourName: string;
      }>(c),
      skus: toApiAll<{
        id: string;
        skuCode: string;
        status: string;
        sizeId: string;
        sizeCode: string;
        sortOrder: number;
      }>(skus.filter((k) => k.style_colour_id === c.id)),
    }));
  }

  async skuByBarcode(value: string) {
    const r = await this.db.one<{ sku_id: string }>(`SELECT sku_id FROM pim.barcode WHERE value = $1`, [
      value,
    ]);
    if (!r) throw AppError.notFound('Barcode', value);
    return (await this.skuInfo([r.sku_id]))[0];
  }

  newId() {
    return uuidv7();
  }
}
