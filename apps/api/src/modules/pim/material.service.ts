import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { OrgService } from '../../platform/org/org.service.js';
import type * as S from './pim.schemas.js';

/** Material library and Comfort Tech technologies (spec §4.2 "Materials"). */
@Injectable()
export class MaterialService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OrgService) private readonly org: OrgService,
  ) {}

  list(q: { type?: string; search?: string }) {
    return this.db
      .query(
        `SELECT m.*, coalesce(array_agg(t.code ORDER BY t.code) FILTER (WHERE t.code IS NOT NULL), '{}') AS technologies
         FROM pim.material m LEFT JOIN pim.material_technology mt ON mt.material_id = m.id LEFT JOIN pim.technology t ON t.id = mt.technology_id
         WHERE ($1::text IS NULL OR m.material_type = $1) AND ($2::text IS NULL OR m.material_code ILIKE $2 || '%' OR m.name ILIKE '%' || $2 || '%')
         GROUP BY m.id ORDER BY m.material_code LIMIT 1000`,
        [q.type ?? null, q.search ?? null],
      )
      .then(toApiAll);
  }

  async get(id: string) {
    const m = await getRow(this.db, 'pim.material', id, 'Material');
    const tech = await this.db.query(
      `SELECT t.* FROM pim.material_technology mt JOIN pim.technology t ON t.id = mt.technology_id WHERE mt.material_id = $1`,
      [id],
    );
    const conv = await this.db.query(`SELECT * FROM org.uom_conversion WHERE material_id = $1`, [id]);
    return { ...toApi(m), technologies: toApiAll(tech), conversions: toApiAll(conv) };
  }

  async create(v: z.infer<typeof S.MaterialIn>) {
    if (!(await this.db.one(`SELECT 1 FROM org.uom WHERE code = $1`, [v.baseUom])))
      throw AppError.notFound('UOM', v.baseUom);
    return this.db.tx(async () => {
      const { technologyIds, conversions, ...rest } = v;
      const row = await insertRow(this.db, 'pim.material', rest);
      await this.setTech(row.id as string, technologyIds);
      for (const c of conversions)
        await this.org.upsertUomConversion({
          materialId: row.id as string,
          fromUom: c.fromUom,
          toUom: c.toUom,
          factor: String(c.factor),
        });
      await this.audit.record({
        action: 'create',
        subjectType: 'pim.material',
        subjectId: row.id as string,
        after: v,
      });
      return toApi(row);
    });
  }

  async update(id: string, v: z.infer<typeof S.MaterialPatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await getRow(this.db, 'pim.material', id, 'Material');
      const { technologyIds, conversions, ...rest } = v;
      const row = await updateRow(this.db, 'pim.material', id, rest, version);
      if (technologyIds) await this.setTech(id, technologyIds);
      for (const c of conversions ?? [])
        await this.org.upsertUomConversion({
          materialId: id,
          fromUom: c.fromUom,
          toUom: c.toUom,
          factor: String(c.factor),
        });
      await this.audit.record({
        action: 'update',
        subjectType: 'pim.material',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  private async setTech(id: string, ids: string[]) {
    await this.db.query(`DELETE FROM pim.material_technology WHERE material_id = $1`, [id]);
    for (const t of new Set(ids))
      await this.db.query(`INSERT INTO pim.material_technology (material_id, technology_id) VALUES ($1,$2)`, [
        id,
        t,
      ]);
  }

  technologies() {
    return this.db.query(`SELECT * FROM pim.technology ORDER BY name`).then(toApiAll);
  }

  async materialInfo(ids: string[]) {
    return toApiAll(
      await this.db.query(
        `SELECT id, material_code, name, material_type, base_uom, status FROM pim.material WHERE id = ANY($1::uuid[])`,
        [ids],
      ),
    );
  }
}
