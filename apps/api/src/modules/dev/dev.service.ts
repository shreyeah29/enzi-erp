import { Inject, Injectable } from '@nestjs/common';
import { Db } from '../../platform/db/db.js';
import { AppError } from '../../platform/errors/app-error.js';
import { StyleService } from '../pim/index.js';
import { evaluateMeasurements, type MeasurementSummary, type PomTolerance } from './measurement.js';

export interface ReleasedTechPack {
  id: string;
  styleId: string;
  versionNo: number;
  releasedAt: Date;
}

export interface SizeTolerances {
  styleId: string;
  sizeId: string;
  techPackId: string;
  versionNo: number;
  points: PomTolerance[];
}

/**
 * Public read API of DEV for other modules (SRC records the tech-pack version on PO lines; QA reads the released
 * measurement spec for inspections, AC-12). Exported through index.ts.
 */
@Injectable()
export class DevService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(StyleService) private readonly styles: StyleService,
  ) {}

  /** The released tech pack of a style, or null. */
  async releasedTechPack(styleId: string): Promise<ReleasedTechPack | null> {
    const r = await this.db.one<{ id: string; style_id: string; version_no: number; released_at: Date }>(
      `SELECT id, style_id, version_no, released_at FROM dev.tech_pack WHERE style_id = $1 AND status = 'released'`,
      [styleId],
    );
    return r ? { id: r.id, styleId: r.style_id, versionNo: r.version_no, releasedAt: r.released_at } : null;
  }

  /** A tech-pack version of the style that was released at some point (status released or superseded), or null. */
  private async releasedVersion(styleId: string, techPackId: string): Promise<ReleasedTechPack | null> {
    const r = await this.db.one<{ id: string; style_id: string; version_no: number; released_at: Date }>(
      `SELECT id, style_id, version_no, released_at FROM dev.tech_pack
       WHERE id = $1 AND style_id = $2 AND status IN ('released','superseded')`,
      [techPackId, styleId],
    );
    return r ? { id: r.id, styleId: r.style_id, versionNo: r.version_no, releasedAt: r.released_at } : null;
  }

  /**
   * AC-12: per-style, per-POM tolerances for one size, from the released tech pack.
   * Throws DEV_NO_RELEASED_TECH_PACK when the style has none, and DEV_SIZE_NOT_IN_SCALE for a foreign size.
   * `techPackId` pins a specific released (or since superseded) version of the style, e.g. the one on a PO line (QA).
   */
  async measurementTolerances(styleId: string, sizeId: string, techPackId?: string): Promise<SizeTolerances> {
    const tp = techPackId
      ? await this.releasedVersion(styleId, techPackId)
      : await this.releasedTechPack(styleId);
    if (!tp)
      throw AppError.rule('DEV_NO_RELEASED_TECH_PACK', 'The style has no released tech pack', { styleId });
    const sizes = await this.styles.styleSizes(styleId);
    if (!sizes.some((s) => s.id === sizeId))
      throw AppError.rule('DEV_SIZE_NOT_IN_SCALE', "The size is not in the style's scale", { sizeId });
    const rows = await this.db.query<{
      pom_code: string;
      description: string;
      value_cm: string;
      tolerance_minus_cm: string;
      tolerance_plus_cm: string;
    }>(
      `SELECT p.pom_code, p.description, s.value_cm, p.tolerance_minus_cm, p.tolerance_plus_cm
       FROM dev.measurement_point p JOIN dev.measurement_spec s ON s.measurement_point_id = p.id AND s.size_id = $2
       WHERE p.tech_pack_id = $1 ORDER BY p.sort_order, p.pom_code`,
      [tp.id, sizeId],
    );
    return {
      styleId,
      sizeId,
      techPackId: tp.id,
      versionNo: tp.versionNo,
      points: rows.map((r) => ({
        pomCode: r.pom_code,
        description: r.description,
        specCm: r.value_cm,
        toleranceMinusCm: r.tolerance_minus_cm,
        tolerancePlusCm: r.tolerance_plus_cm,
      })),
    };
  }

  /** Convenience for QA and the sample review screen: evaluate measurements and count those out of tolerance. */
  async evaluate(
    styleId: string,
    sizeId: string,
    measurements: { pomCode: string; measuredCm: string | number }[],
  ): Promise<MeasurementSummary & { techPackId: string; versionNo: number }> {
    const t = await this.measurementTolerances(styleId, sizeId);
    return {
      techPackId: t.techPackId,
      versionNo: t.versionNo,
      ...evaluateMeasurements(t.points, measurements),
    };
  }
}
