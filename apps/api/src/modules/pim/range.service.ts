import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import type * as S from './pim.schemas.js';

/** Range structure, categories, size scales and colours (spec §4.2 "Range structure", "Size & colour"). */
@Injectable()
export class RangeService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private async create(table: string, v: Record<string, unknown>) {
    return this.db.tx(async () => {
      const row = await insertRow(this.db, table, v);
      await this.audit.record({
        action: 'create',
        subjectType: table,
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  seasons() {
    return this.db.query(`SELECT * FROM pim.season ORDER BY start_date DESC`).then(toApiAll);
  }
  createSeason(v: z.infer<typeof S.SeasonIn>) {
    if (v.endDate < v.startDate)
      throw AppError.badRequest('DATE_RANGE_INVALID', 'endDate is before startDate');
    return this.create('pim.season', v);
  }
  collections(seasonId?: string) {
    return this.db
      .query(`SELECT * FROM pim.collection WHERE ($1::uuid IS NULL OR season_id = $1) ORDER BY code`, [
        seasonId ?? null,
      ])
      .then(toApiAll);
  }
  createCollection(v: z.infer<typeof S.CollectionIn>) {
    return this.create('pim.collection', v);
  }
  drops(collectionId?: string) {
    return this.db
      .query(
        `SELECT * FROM pim.drop_release WHERE ($1::uuid IS NULL OR collection_id = $1) ORDER BY release_at NULLS LAST, code`,
        [collectionId ?? null],
      )
      .then(toApiAll);
  }
  createDrop(v: z.infer<typeof S.DropIn>) {
    if (v.memberEarlyAccessAt && (!v.releaseAt || v.memberEarlyAccessAt > v.releaseAt)) {
      throw AppError.rule(
        'EARLY_ACCESS_AFTER_RELEASE',
        'Member early access must start on or before the release',
      );
    }
    return this.create('pim.drop_release', v);
  }

  categories() {
    return this.db
      .query(`SELECT c.*, c.path::text AS path FROM pim.category c ORDER BY c.path`)
      .then(toApiAll);
  }

  async createCategory(v: z.infer<typeof S.CategoryIn>) {
    let level = 1;
    let path = v.code;
    if (v.parentId) {
      const p = await this.db.one<{ level: number; path: string }>(
        `SELECT level, path::text AS path FROM pim.category WHERE id = $1`,
        [v.parentId],
      );
      if (!p) throw AppError.notFound('Parent category', v.parentId);
      if (p.level >= 3) throw AppError.rule('CATEGORY_TOO_DEEP', 'Categories have at most 3 levels');
      level = p.level + 1;
      path = `${p.path}.${v.code}`;
    }
    return this.db.tx(async () => {
      const row = await this.db.one(
        `INSERT INTO pim.category (id, parent_id, code, name, level, path, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$6::ltree,null,null) RETURNING *, path::text AS path`,
        [uuidv7(), v.parentId ?? null, v.code, v.name, level, path],
      );
      await this.audit.record({
        action: 'create',
        subjectType: 'pim.category',
        subjectId: row!.id as string,
        after: row,
      });
      return toApi(row!);
    });
  }

  sizeScales() {
    return this.db
      .query(
        `SELECT sc.*, json_agg(json_build_object('id', s.id, 'code', s.code, 'label', s.label, 'sortOrder', s.sort_order) ORDER BY s.sort_order) AS sizes
         FROM pim.size_scale sc LEFT JOIN pim.size s ON s.size_scale_id = sc.id GROUP BY sc.id ORDER BY sc.code`,
      )
      .then(toApiAll);
  }

  async createSizeScale(v: z.infer<typeof S.SizeScaleIn>) {
    const codes = new Set(v.sizes.map((s) => s.code));
    if (codes.size !== v.sizes.length)
      throw AppError.badRequest('DUPLICATE_SIZE', 'Size codes must be unique within a scale');
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'pim.size_scale', { code: v.code, name: v.name });
      for (const [i, s] of v.sizes.entries()) {
        await this.db.query(
          `INSERT INTO pim.size (id, size_scale_id, code, label, sort_order) VALUES ($1,$2,$3,$4,$5)`,
          [uuidv7(), row.id, s.code, s.label, i + 1],
        );
      }
      await this.audit.record({
        action: 'create',
        subjectType: 'pim.size_scale',
        subjectId: row.id as string,
        after: v,
      });
      return toApi(row);
    });
  }

  colours() {
    return this.db.query(`SELECT * FROM pim.colour ORDER BY code`).then(toApiAll);
  }
  createColour(v: z.infer<typeof S.ColourIn>) {
    return this.create('pim.colour', v);
  }
}
