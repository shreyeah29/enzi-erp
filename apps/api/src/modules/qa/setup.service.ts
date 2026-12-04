import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { OrgService } from '../../platform/org/org.service.js';
import type * as S from './qa.schemas.js';
import { type BandLimits, effectiveSampleSize } from './sampling.js';

export interface PlanRow {
  id: string;
  code: string;
  aql: string;
  aql_minor: string;
  inspection_level: string;
  accept_critical: number;
  is_default: boolean;
  status: string;
}
interface BandRow {
  lot_min: number;
  lot_max: number | null;
  code_letter: string;
  sample_size: number;
  accept_critical: number;
  accept_major: number;
  reject_major: number;
  accept_minor: number;
  reject_minor: number;
}
export interface DefectTypeRow {
  id: string;
  code: string;
  name: string;
  default_class: 'minor' | 'major' | 'critical';
  is_measurement: boolean;
  status: string;
}

/** Plan band chosen for a lot, with the sample size actually required (100 % for lots smaller than the sample). */
export interface LotPlan extends BandLimits {
  planId: string;
  planCode: string;
  lotQty: number;
  planSampleSize: number;
}

/**
 * QA set-up (spec §4.5(b) "Set-up"): sampling plans built from the seeded ISO 2859-1 tables (Table I code letters and
 * Table II-A single sampling, normal inspection) and the defect catalogue. Defect codes are reason codes in the
 * `defect` domain, so defects recorded anywhere (QA, returns) share one list.
 */
@Injectable()
export class QaSetupService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OrgService) private readonly org: OrgService,
  ) {}

  // ---------- sampling plans ----------
  async listPlans() {
    return toApiAll(await this.db.query(`SELECT * FROM qa.sampling_plan ORDER BY is_default DESC, code`));
  }

  async getPlan(id: string) {
    const plan = await getRow<PlanRow>(this.db, 'qa.sampling_plan', id, 'Sampling plan');
    const bands = await this.db.query(
      `SELECT * FROM qa.sampling_plan_band WHERE plan_id = $1 ORDER BY lot_min`,
      [id],
    );
    return { ...toApi(plan), bands: toApiAll(bands) };
  }

  /** The default plan: AQL 4.0, General II, single, normal [ASM OD-08]. */
  async defaultPlan(): Promise<PlanRow> {
    const p = await this.db.one<PlanRow>(
      `SELECT * FROM qa.sampling_plan WHERE is_default AND status = 'active'`,
    );
    if (!p) throw AppError.rule('QA_NO_DEFAULT_PLAN', 'No active default sampling plan is configured');
    return p;
  }

  /** Build a plan's lot-size bands from the ISO tables for its AQLs and inspection level. */
  async createPlan(v: z.infer<typeof S.SamplingPlanIn>) {
    return this.db.tx(async () => {
      const aqlMinor = v.aqlMinor ?? v.aql;
      for (const a of [v.aql, aqlMinor]) {
        const ok = await this.db.one(`SELECT 1 FROM qa.iso_single_normal WHERE aql = $1 LIMIT 1`, [a]);
        if (!ok)
          throw AppError.rule('QA_AQL_NOT_TABULATED', `AQL ${a} is not in the seeded ISO 2859-1 table`, {
            aql: a,
          });
      }
      if (await this.db.one(`SELECT 1 FROM qa.sampling_plan WHERE code = $1`, [v.code]))
        throw AppError.conflict('QA_PLAN_CODE_TAKEN', `Sampling plan ${v.code} exists`);
      if (v.isDefault) await this.db.query(`UPDATE qa.sampling_plan SET is_default = false WHERE is_default`);
      const plan = await insertRow<PlanRow>(this.db, 'qa.sampling_plan', {
        code: v.code,
        name: v.name,
        aql: v.aql,
        aqlMinor,
        inspectionLevel: v.inspectionLevel,
        acceptCritical: v.acceptCritical,
        isDefault: v.isDefault,
      });
      const bands = await this.db.query<BandRow>(
        `SELECT CASE WHEN c.lot_min = 2 THEN 1 ELSE c.lot_min END AS lot_min, c.lot_max, c.code_letter,
           greatest(ma.sample_size, mi.sample_size) AS sample_size, ma.accept_no AS accept_major, ma.reject_no AS reject_major,
           mi.accept_no AS accept_minor, mi.reject_no AS reject_minor
         FROM qa.iso_code_letter c
         JOIN qa.iso_single_normal ma ON ma.aql = $2 AND ma.code_letter = c.code_letter
         JOIN qa.iso_single_normal mi ON mi.aql = $3 AND mi.code_letter = c.code_letter
         WHERE c.inspection_level = $1 ORDER BY c.lot_min`,
        [v.inspectionLevel, v.aql, aqlMinor],
      );
      for (const b of bands)
        await insertRow(this.db, 'qa.sampling_plan_band', {
          ...b,
          planId: plan.id,
          acceptCritical: v.acceptCritical,
        });
      await this.audit.record({
        action: 'create',
        subjectType: 'qa.sampling_plan',
        subjectId: plan.id,
        after: { ...v, aqlMinor },
      });
      return this.getPlan(plan.id);
    });
  }

  async updatePlan(id: string, v: z.infer<typeof S.SamplingPlanPatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await getRow<PlanRow>(this.db, 'qa.sampling_plan', id, 'Sampling plan');
      if (v.status === 'inactive' && before.is_default)
        throw AppError.rule('QA_DEFAULT_PLAN_INACTIVE', 'Make another plan the default first');
      if (v.isDefault)
        await this.db.query(`UPDATE qa.sampling_plan SET is_default = false WHERE is_default AND id <> $1`, [
          id,
        ]);
      const row = await updateRow<PlanRow>(this.db, 'qa.sampling_plan', id, { ...v }, version);
      if (row.is_default && row.status !== 'active')
        throw AppError.rule('QA_DEFAULT_PLAN_INACTIVE', 'The default plan must be active');
      await this.audit.record({
        action: 'update',
        subjectType: 'qa.sampling_plan',
        subjectId: id,
        before,
        after: row,
      });
      return this.getPlan(id);
    });
  }

  /** AC-11: the band of a plan for a lot quantity: code letter, sample size and accept / reject numbers. */
  async lotPlan(planId: string, lotQty: number): Promise<LotPlan> {
    const plan = await getRow<PlanRow>(this.db, 'qa.sampling_plan', planId, 'Sampling plan');
    if (plan.status !== 'active')
      throw AppError.rule('QA_PLAN_INACTIVE', `Sampling plan ${plan.code} is inactive`);
    const b = await this.db.one<BandRow>(
      `SELECT * FROM qa.sampling_plan_band WHERE plan_id = $1 AND lot_min <= $2 AND (lot_max IS NULL OR lot_max >= $2)`,
      [planId, lotQty],
    );
    if (!b)
      throw AppError.rule('QA_NO_BAND', `Sampling plan ${plan.code} has no band for a lot of ${lotQty}`);
    return {
      planId,
      planCode: plan.code,
      lotQty,
      codeLetter: b.code_letter,
      planSampleSize: b.sample_size,
      sampleSize: effectiveSampleSize(b.sample_size, lotQty),
      acceptCritical: b.accept_critical,
      acceptMajor: b.accept_major,
      rejectMajor: b.reject_major,
      acceptMinor: b.accept_minor,
      rejectMinor: b.reject_minor,
    };
  }

  // ---------- defect catalogue ----------
  async listDefectTypes(all = false) {
    return toApiAll(
      await this.db.query(
        `SELECT * FROM qa.defect_type WHERE ($1 OR status = 'active') ORDER BY is_measurement DESC, code`,
        [all],
      ),
    );
  }

  /** Active defect type by code; the code must also be an active `defect` reason code. */
  async defectType(codeValue: string, note?: string | null): Promise<DefectTypeRow> {
    const reasonId = await this.org.assertReason('defect', codeValue, note);
    const t = await this.db.one<DefectTypeRow>(
      `SELECT * FROM qa.defect_type WHERE reason_code_id = $1 AND status = 'active'`,
      [reasonId],
    );
    if (!t) throw AppError.rule('QA_DEFECT_TYPE_UNKNOWN', `Defect ${codeValue} is not in the QA catalogue`);
    return t;
  }

  /** The defect type that out-of-tolerance garments are counted under (class major unless the catalogue says otherwise). */
  async measurementDefectClass(): Promise<'minor' | 'major' | 'critical'> {
    const t = await this.db.one<DefectTypeRow>(
      `SELECT * FROM qa.defect_type WHERE is_measurement AND status = 'active'`,
    );
    return t?.default_class ?? 'major';
  }

  async createDefectType(v: z.infer<typeof S.DefectTypeIn>) {
    return this.db.tx(async () => {
      if (await this.db.one(`SELECT 1 FROM qa.defect_type WHERE code = $1`, [v.code]))
        throw AppError.conflict('QA_DEFECT_CODE_TAKEN', `Defect type ${v.code} exists`);
      const existing = (await this.org.listReasonCodes('defect')) as { id: string; code: string }[];
      const reasonId =
        existing.find((r) => r.code === v.code)?.id ??
        (
          (await this.org.createReasonCode({
            domain: 'defect',
            code: v.code,
            description: v.name,
            requiresNote: false,
          })) as { id: string }
        ).id;
      const row = await insertRow(this.db, 'qa.defect_type', {
        code: v.code,
        name: v.name,
        defaultClass: v.defaultClass,
        reasonCodeId: reasonId,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'qa.defect_type',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async updateDefectType(id: string, v: z.infer<typeof S.DefectTypePatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await getRow(this.db, 'qa.defect_type', id, 'Defect type');
      const row = await updateRow(this.db, 'qa.defect_type', id, { ...v }, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'qa.defect_type',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }
}
