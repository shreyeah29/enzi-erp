import { Inject, Injectable } from '@nestjs/common';
import { StateMachine, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { MaterialService, StyleService } from '../pim/index.js';
import type * as S from './dev.schemas.js';
import { gradeLinear } from './measurement.js';

export type TechPackStatus = 'draft' | 'released' | 'superseded';
type TechPackAction = 'release' | 'supersede';

/** Tech pack lifecycle (spec §4.3 (c)): released versions are immutable; a change creates a new version. */
export const techPackLifecycle = new StateMachine<TechPackStatus, TechPackAction>('tech_pack', {
  release: { from: ['draft'], to: 'released' },
  supersede: { from: ['released'], to: 'superseded' },
});

export interface TechPackRow {
  id: string;
  style_id: string;
  version_no: number;
  status: TechPackStatus;
  notes: string | null;
  released_at: Date | null;
}
interface BomRow {
  id: string;
  tech_pack_id: string;
  style_colour_id: string | null;
  material_id: string;
}

/** Tech packs, measurement specifications (POM × size with tolerances) and the style BOM (spec §4.3, §5.6). */
@Injectable()
export class TechPackService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(MaterialService) private readonly materials: MaterialService,
  ) {}

  /** Tech-pack version history (spec §4.3 (e)). */
  async list(q: z.infer<typeof S.TechPackListQuery>) {
    return toApiAll(
      await this.db.query(
        `SELECT t.*, u.display_name AS released_by_name,
           (SELECT count(*)::int FROM dev.measurement_point p WHERE p.tech_pack_id = t.id) AS pom_count,
           (SELECT count(*)::int FROM dev.bom_line b WHERE b.tech_pack_id = t.id) AS bom_line_count
         FROM dev.tech_pack t LEFT JOIN iam."user" u ON u.id = t.released_by
         WHERE ($1::uuid IS NULL OR t.style_id = $1) AND ($2::text IS NULL OR t.status = $2)
         ORDER BY t.style_id, t.version_no DESC LIMIT $3`,
        [q.styleId ?? null, q.status ?? null, q.limit],
      ),
    );
  }

  async get(id: string) {
    const t = await getRow<TechPackRow>(this.db, 'dev.tech_pack', id, 'Tech pack');
    return {
      ...toApi(t),
      allowedActions: techPackLifecycle.allowedActions(t.status),
      measurements: await this.measurements(id),
      bom: await this.bom(id),
      attachments: await this.files.attachments('dev.tech_pack', id),
    };
  }

  private async lockDraft(id: string): Promise<TechPackRow> {
    const t = await lockRow<TechPackRow>(this.db, 'dev.tech_pack', id, 'Tech pack');
    if (t.status !== 'draft')
      throw AppError.rule(
        'DEV_TECH_PACK_IMMUTABLE',
        `Tech pack v${t.version_no} is ${t.status}; create a new version to change it`,
      );
    return t;
  }

  /** New version for a style. Copies POMs, values and BOM from `copyFromId` or the latest version. */
  async create(v: z.infer<typeof S.TechPackIn>) {
    await this.styles.styleSizes(v.styleId); // 404 when the style is missing
    return this.db.tx(async () => {
      await this.db.query(`SELECT pg_advisory_xact_lock(hashtext('dev.tech_pack:' || $1))`, [v.styleId]);
      const draft = await this.db.one<{ version_no: number }>(
        `SELECT version_no FROM dev.tech_pack WHERE style_id = $1 AND status = 'draft'`,
        [v.styleId],
      );
      if (draft)
        throw AppError.rule(
          'DEV_TECH_PACK_DRAFT_EXISTS',
          `Draft v${draft.version_no} already exists for this style`,
        );
      const latest = await this.db.one<{ id: string; version_no: number }>(
        `SELECT id, version_no FROM dev.tech_pack WHERE style_id = $1 ORDER BY version_no DESC LIMIT 1`,
        [v.styleId],
      );
      let source: string | null = null;
      if (v.copyFromId) {
        const src = await getRow<TechPackRow>(this.db, 'dev.tech_pack', v.copyFromId, 'Tech pack');
        if (src.style_id !== v.styleId)
          throw AppError.rule('DEV_TECH_PACK_OTHER_STYLE', 'Copy from a version of the same style');
        source = src.id;
      } else if (v.copy && latest) source = latest.id;
      const row = await insertRow<TechPackRow>(this.db, 'dev.tech_pack', {
        styleId: v.styleId,
        versionNo: (latest?.version_no ?? 0) + 1,
        status: 'draft',
        basedOnId: source,
        notes: v.notes,
      });
      if (source) await this.copyContent(source, row.id);
      await this.audit.record({
        action: 'create',
        subjectType: 'dev.tech_pack',
        subjectId: row.id,
        after: { ...row, basedOnId: source },
      });
      return this.get(row.id);
    });
  }

  private async copyContent(fromId: string, toId: string) {
    const uid = RequestContext.userId();
    const points = await this.db.query<{ id: string }>(
      `SELECT id FROM dev.measurement_point WHERE tech_pack_id = $1`,
      [fromId],
    );
    for (const p of points) {
      const np = uuidv7();
      await this.db.query(
        `INSERT INTO dev.measurement_point (id, tech_pack_id, pom_code, description, tolerance_minus_cm, tolerance_plus_cm, sort_order, created_by, updated_by)
         SELECT $1, $2, pom_code, description, tolerance_minus_cm, tolerance_plus_cm, sort_order, $4, $4 FROM dev.measurement_point WHERE id = $3`,
        [np, toId, p.id, uid],
      );
      await this.db.query(
        `INSERT INTO dev.measurement_spec (measurement_point_id, size_id, value_cm)
         SELECT $1, size_id, value_cm FROM dev.measurement_spec WHERE measurement_point_id = $2`,
        [np, p.id],
      );
    }
    const lines = await this.db.query<{ id: string }>(`SELECT id FROM dev.bom_line WHERE tech_pack_id = $1`, [
      fromId,
    ]);
    for (const l of lines) {
      await this.db.query(
        `INSERT INTO dev.bom_line (id, tech_pack_id, style_colour_id, material_id, placement, consumption_per_unit, uom, wastage_pct,
           supplied_by, sort_order, notes, created_by, updated_by)
         SELECT $1, $2, style_colour_id, material_id, placement, consumption_per_unit, uom, wastage_pct, supplied_by, sort_order, notes, $4, $4
         FROM dev.bom_line WHERE id = $3`,
        [uuidv7(), toId, l.id, uid],
      );
    }
  }

  async update(id: string, v: z.infer<typeof S.TechPackPatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await this.lockDraft(id);
      const row = await updateRow(this.db, 'dev.tech_pack', id, { notes: v.notes }, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'dev.tech_pack',
        subjectId: id,
        before: { notes: before.notes },
        after: { notes: v.notes },
      });
      return toApi(row);
    });
  }

  async release(id: string) {
    return this.db.tx(async () => {
      const t = await lockRow<TechPackRow>(this.db, 'dev.tech_pack', id, 'Tech pack');
      const r = techPackLifecycle.transition(t.status, 'release');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      const prev = await this.db.one<TechPackRow>(
        `SELECT * FROM dev.tech_pack WHERE style_id = $1 AND status = 'released' FOR UPDATE`,
        [t.style_id],
      );
      if (prev) {
        const s = techPackLifecycle.transition(prev.status, 'supersede');
        if (!s.ok) throw AppError.rule(s.code, s.message, s.details);
        await updateRow(this.db, 'dev.tech_pack', prev.id, { status: s.value });
        await this.audit.record({
          action: 'state_change',
          subjectType: 'dev.tech_pack',
          subjectId: prev.id,
          before: { status: prev.status },
          after: { status: s.value, supersededBy: id },
        });
      }
      const row = await updateRow<TechPackRow>(this.db, 'dev.tech_pack', id, {
        status: r.value,
        releasedAt: new Date(),
        releasedBy: RequestContext.userId(),
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'dev.tech_pack',
        subjectId: id,
        before: { status: t.status },
        after: { status: r.value },
      });
      await this.outbox.publish('dev.tech_pack.released', 'dev.tech_pack', id, {
        techPackId: id,
        styleId: t.style_id,
        versionNo: t.version_no,
        supersededTechPackId: prev?.id ?? null,
      });
      return toApi(row);
    });
  }

  // ---------- measurement spec ----------
  /** POM × size grid with per-POM tolerances. */
  async measurements(techPackId: string) {
    const t = await getRow<TechPackRow>(this.db, 'dev.tech_pack', techPackId, 'Tech pack');
    const sizes = await this.styles.styleSizes(t.style_id);
    const points = await this.db.query<{
      id: string;
      pom_code: string;
      description: string;
      tolerance_minus_cm: string;
      tolerance_plus_cm: string;
      sort_order: number;
    }>(`SELECT * FROM dev.measurement_point WHERE tech_pack_id = $1 ORDER BY sort_order, pom_code`, [
      techPackId,
    ]);
    const specs = await this.db.query<{ measurement_point_id: string; size_id: string; value_cm: string }>(
      `SELECT s.* FROM dev.measurement_spec s JOIN dev.measurement_point p ON p.id = s.measurement_point_id WHERE p.tech_pack_id = $1`,
      [techPackId],
    );
    const codeOf = new Map(sizes.map((s) => [s.id, s.code]));
    return {
      sizes,
      points: points.map((p) => {
        const values: Record<string, string> = {};
        for (const s of specs)
          if (s.measurement_point_id === p.id) values[codeOf.get(s.size_id) ?? s.size_id] = s.value_cm;
        return {
          id: p.id,
          pomCode: p.pom_code,
          description: p.description,
          toleranceMinusCm: p.tolerance_minus_cm,
          tolerancePlusCm: p.tolerance_plus_cm,
          sortOrder: p.sort_order,
          values,
        };
      }),
    };
  }

  /** Replace the measurement spec of a draft tech pack. Sizes are size codes of the style's scale. */
  async setMeasurements(techPackId: string, v: S.MeasurementsIn) {
    return this.db.tx(async () => {
      const t = await this.lockDraft(techPackId);
      const sizes = await this.styles.styleSizes(t.style_id);
      const idOf = new Map(sizes.map((s) => [s.code, s.id]));
      const codes = sizes.map((s) => s.code);
      const before = await this.measurements(techPackId);
      await this.db.query(`DELETE FROM dev.measurement_point WHERE tech_pack_id = $1`, [techPackId]);
      for (const [i, p] of v.points.entries()) {
        let values: Record<string, string> = {};
        if (p.grading) {
          if (!idOf.has(p.grading.baseSize))
            throw AppError.rule(
              'DEV_SIZE_NOT_IN_SCALE',
              `Size ${p.grading.baseSize} is not in the style's scale`,
              {
                pomCode: p.pomCode,
              },
            );
          try {
            values = gradeLinear(codes, p.grading.baseSize, p.grading.baseValueCm, p.grading.incrementCm);
          } catch (e) {
            throw AppError.rule('DEV_GRADING_INVALID', (e as Error).message, { pomCode: p.pomCode });
          }
        }
        Object.assign(values, p.values ?? {});
        const point = await insertRow<{ id: string }>(this.db, 'dev.measurement_point', {
          techPackId,
          pomCode: p.pomCode,
          description: p.description,
          toleranceMinusCm: p.toleranceMinusCm,
          tolerancePlusCm: p.tolerancePlusCm,
          sortOrder: i + 1,
        });
        for (const [code, value] of Object.entries(values)) {
          const sizeId = idOf.get(code);
          if (!sizeId)
            throw AppError.rule('DEV_SIZE_NOT_IN_SCALE', `Size ${code} is not in the style's scale`, {
              pomCode: p.pomCode,
            });
          await this.db.query(
            `INSERT INTO dev.measurement_spec (measurement_point_id, size_id, value_cm) VALUES ($1,$2,$3)`,
            [point.id, sizeId, value],
          );
        }
      }
      const after = await this.measurements(techPackId);
      await this.audit.record({
        action: 'update',
        subjectType: 'dev.tech_pack',
        subjectId: techPackId,
        before: { measurements: before.points },
        after: { measurements: after.points },
      });
      return after;
    });
  }

  // ---------- BOM ----------
  async bom(techPackId: string) {
    const rows = await this.db.query<{ material_id: string; style_colour_id: string | null }>(
      `SELECT * FROM dev.bom_line WHERE tech_pack_id = $1 ORDER BY sort_order, created_at`,
      [techPackId],
    );
    // Material and colourway labels come through PIM's public services (spec §7.3: no cross-module table reads).
    const mats = new Map<string, Record<string, unknown>>();
    const colours = new Map<string, string>();
    for (const r of rows) {
      if (!mats.has(r.material_id)) mats.set(r.material_id, await this.materials.get(r.material_id));
      if (r.style_colour_id && !colours.has(r.style_colour_id))
        colours.set(r.style_colour_id, (await this.styles.styleColour(r.style_colour_id)).code);
    }
    return rows.map((r) => {
      const m = mats.get(r.material_id)!;
      return {
        ...toApi(r),
        materialCode: m.materialCode,
        materialName: m.name,
        materialType: m.materialType,
        styleColourCode: r.style_colour_id ? (colours.get(r.style_colour_id) ?? null) : null,
      };
    });
  }

  private async checkBomRefs(t: TechPackRow, v: { materialId?: string; styleColourId?: string | null }) {
    let baseUom: string | undefined;
    if (v.materialId) {
      const m = (await this.materials.get(v.materialId)) as { status?: string; baseUom?: string };
      if (m.status !== 'active') throw AppError.rule('DEV_MATERIAL_INACTIVE', 'The material is inactive');
      baseUom = m.baseUom;
    }
    if (v.styleColourId) {
      const sc = await this.styles.styleColour(v.styleColourId);
      if (sc.styleId !== t.style_id)
        throw AppError.rule('DEV_STYLE_COLOUR_OTHER_STYLE', 'The colourway belongs to another style');
    }
    return baseUom;
  }

  async addBomLine(techPackId: string, v: z.infer<typeof S.BomLineIn>) {
    return this.db.tx(async () => {
      const t = await this.lockDraft(techPackId);
      const baseUom = await this.checkBomRefs(t, v);
      const row = await insertRow(this.db, 'dev.bom_line', {
        techPackId,
        ...v,
        styleColourId: v.styleColourId ?? null,
        uom: v.uom ?? baseUom,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'dev.bom_line',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  private async bomLine(techPackId: string, lineId: string) {
    const l = await getRow<BomRow>(this.db, 'dev.bom_line', lineId, 'BOM line');
    if (l.tech_pack_id !== techPackId) throw AppError.notFound('BOM line', lineId);
    return l;
  }

  async updateBomLine(techPackId: string, lineId: string, v: z.infer<typeof S.BomLinePatch>) {
    return this.db.tx(async () => {
      const t = await this.lockDraft(techPackId);
      const before = await this.bomLine(techPackId, lineId);
      await this.checkBomRefs(t, v);
      const row = await updateRow(this.db, 'dev.bom_line', lineId, v);
      await this.audit.record({
        action: 'update',
        subjectType: 'dev.bom_line',
        subjectId: lineId,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  async deleteBomLine(techPackId: string, lineId: string) {
    return this.db.tx(async () => {
      await this.lockDraft(techPackId);
      const before = await this.bomLine(techPackId, lineId);
      await this.db.query(`DELETE FROM dev.bom_line WHERE id = $1`, [lineId]);
      await this.audit.record({ action: 'delete', subjectType: 'dev.bom_line', subjectId: lineId, before });
      return { deleted: true };
    });
  }

  // ---------- files ----------
  /** Sketches and pattern files (doc.attachment purpose `tech_pack`). Released versions are immutable. */
  async attachFile(techPackId: string, v: z.infer<typeof S.AttachFileIn>) {
    return this.db.tx(async () => {
      await this.lockDraft(techPackId);
      return this.files.attach({
        fileId: v.fileId,
        subjectType: 'dev.tech_pack',
        subjectId: techPackId,
        purpose: 'tech_pack',
        caption: v.caption,
        capturedAt: v.capturedAt,
        sortOrder: 0,
      });
    });
  }
}
