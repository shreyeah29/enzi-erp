import { Inject, Injectable } from '@nestjs/common';
import { Decimal, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ApprovalService, type ApprovalOutcome } from '../../platform/wf/approval.service.js';
import { ExceptionService } from '../ctl/index.js';
import { DevService, evaluateMeasurements } from '../dev/index.js';
import { StyleService } from '../pim/index.js';
import { PoService } from '../src/index.js';
import type * as S from './qa.schemas.js';
import { computeResult, failedClasses, outOfTolerancePieces } from './sampling.js';
import { QaSetupService } from './setup.service.js';

export type InspectionStatus = 'planned' | 'in_progress' | 'submitted' | 'closed' | 'cancelled';
type InspectionAction = 'start' | 'submit' | 'close' | 'cancel';

/** Inspection lifecycle (spec §5.8 status). Results are computed at submit; release or disposition closes it. */
export const inspectionLifecycle = new StateMachine<InspectionStatus, InspectionAction>('inspection', {
  start: { from: ['planned'], to: 'in_progress' },
  submit: { from: ['planned', 'in_progress'], to: 'submitted' },
  close: { from: ['submitted'], to: 'closed' },
  cancel: { from: ['planned', 'in_progress'], to: 'cancelled' },
});

export const INSPECTION_SUBJECT = 'qa.inspection';
export const DISPOSITION_SUBJECT = 'qa.disposition';

/** PO statuses QA may inspect against (receipt inspections also after shipment). */
const INSPECTABLE = ['approved', 'issued', 'in_production', 'partially_shipped', 'shipped'];

interface InspectionRow {
  id: string;
  inspection_no: string;
  inspection_type: 'material' | 'inline' | 'final' | 'receipt' | 're_inspection';
  parent_inspection_id: string | null;
  root_inspection_type: 'material' | 'inline' | 'final' | 'receipt';
  po_id: string;
  supplier_id: string;
  legal_entity_id: string;
  location_id: string | null;
  inspector_user_id: string;
  inspector_kind: string;
  sampling_plan_id: string;
  lot_qty: number;
  code_letter: string;
  sample_size: number;
  sample_inspected: number | null;
  accept_critical: number;
  accept_major: number;
  reject_major: number;
  accept_minor: number;
  reject_minor: number;
  critical_count: number;
  major_count: number;
  minor_count: number;
  measurement_defects: number;
  computed_result: 'pending' | 'pass' | 'fail';
  result: 'pending' | 'pass' | 'fail';
  released_at: Date | null;
  status: InspectionStatus;
  notes: string | null;
}
interface LotRow {
  id: string;
  inspection_id: string;
  po_line_id: string;
  sku_id: string | null;
  style_id: string | null;
  size_id: string | null;
  tech_pack_id: string | null;
  lot_qty: number;
  released_qty: number;
}
interface DispositionRow {
  id: string;
  inspection_id: string;
  outcome: 'send_back_to_supplier' | 'rework' | 'special_use';
  status: 'decided' | 'pending_approval' | 'approved' | 'rejected';
  approval_request_id: string | null;
}
interface PoLineInfo {
  id: string;
  poId: string;
  poNo: string;
  poStatus: string;
  supplierId: string;
  legalEntityId: string;
  skuId: string | null;
  styleColourId: string | null;
  techPackId: string | null;
  qtyOrdered: string;
  qtyCancelled: string;
  qtyReleased: string;
  qtyTolerancePct: string;
}

type Defect = z.infer<typeof S.DefectIn>;
type Piece = z.infer<typeof S.PieceIn>;

/**
 * Inspections (spec §4.5, §5.8, §6.3 W3). Inspectors record defects, measurements and photos against PO lines; the
 * result is computed from the sampling band of the lot. A QC Manager releases passed final-inspection quantity
 * (`qa.lot.released`, consumed by SRC), overrides results with a reason, decides failure dispositions and performs
 * re-inspections after rework. A failed inspection raises a `failed_inspection` exception in CTL.
 */
@Injectable()
export class InspectionService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
    @Inject(PoService) private readonly pos: PoService,
    @Inject(DevService) private readonly dev: DevService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(QaSetupService) private readonly setup: QaSetupService,
  ) {}

  // ======================================================================================
  // reads
  // ======================================================================================
  private async visibility(params: unknown[]): Promise<string> {
    const f = await this.access.scopeFilter('qa.inspection.view');
    params.push(RequestContext.userId());
    return `(i.inspector_user_id = $${params.length} OR ${scopeSql(f, 'i.legal_entity_id', 'i.location_id', params)})`;
  }

  async list(q: z.infer<typeof S.ListQuery>, opts: { mineOnly?: boolean } = {}) {
    const p: unknown[] = [];
    const where = [await this.visibility(p)];
    if (q.mine || opts.mineOnly) where.push(`i.inspector_user_id = $${p.push(RequestContext.userId())}`);
    if (q.status) where.push(`i.status = ANY($${p.push(q.status.split(','))}::text[])`);
    if (q.result) where.push(`i.result = $${p.push(q.result)}`);
    if (q.type) where.push(`i.inspection_type = $${p.push(q.type)}`);
    if (q.poId) where.push(`i.po_id = $${p.push(q.poId)}`);
    if (q.supplierId) where.push(`i.supplier_id = $${p.push(q.supplierId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT i.*, u.display_name AS inspector_name,
           (SELECT d.outcome FROM qa.disposition d WHERE d.inspection_id = i.id) AS disposition
         FROM qa.inspection i JOIN iam."user" u ON u.id = i.inspector_user_id
         WHERE ${where.join(' AND ')} ORDER BY coalesce(i.scheduled_on, i.created_at::date) DESC, i.created_at DESC
         LIMIT $${p.length}`,
        p,
      ),
    );
  }

  private async load(id: string, lock = false): Promise<InspectionRow> {
    const p: unknown[] = [id];
    const vis = await this.visibility(p);
    const row = await this.db.one<InspectionRow>(
      `SELECT i.* FROM qa.inspection i WHERE i.id = $1 AND ${vis}${lock ? ' FOR UPDATE' : ''}`,
      p,
    );
    if (!row) throw AppError.notFound('Inspection', id);
    return row;
  }

  async get(id: string) {
    const row = await this.load(id);
    return this.detail(row);
  }

  private async detail(row: InspectionRow) {
    const id = row.id;
    // Sequential: inside a transaction all queries share one connection.
    const lots = await this.db.query(
      `SELECT * FROM qa.inspection_lot WHERE inspection_id = $1 ORDER BY created_at, id`,
      [id],
    );
    const defects = await this.db.query(
      `SELECT r.*, t.code AS defect_code, t.name AS defect_name FROM qa.defect_record r
       JOIN qa.defect_type t ON t.id = r.defect_type_id WHERE r.inspection_id = $1 ORDER BY r.created_at, r.id`,
      [id],
    );
    const measurements = await this.db.query(
      `SELECT * FROM qa.measurement_result WHERE inspection_id = $1 ORDER BY po_line_id, piece_no, pom_code`,
      [id],
    );
    const disposition = await this.db.one(`SELECT * FROM qa.disposition WHERE inspection_id = $1`, [id]);
    const children = await this.db.query(
      `SELECT id, inspection_no, status, result FROM qa.inspection WHERE parent_inspection_id = $1 ORDER BY created_at`,
      [id],
    );
    const photos = await this.files.attachments(INSPECTION_SUBJECT, id);
    return {
      ...toApi(row),
      allowedActions: inspectionLifecycle.allowedActions(row.status),
      failedClasses:
        row.result === 'pending'
          ? []
          : failedClasses(
              { critical: row.critical_count, major: row.major_count, minor: row.minor_count },
              this.limits(row),
            ),
      lots: toApiAll(lots),
      defects: toApiAll(defects),
      measurements: toApiAll(measurements),
      disposition: disposition ? toApi(disposition) : null,
      reInspections: toApiAll(children),
      photos,
    };
  }

  private limits(r: InspectionRow) {
    return {
      codeLetter: r.code_letter,
      sampleSize: r.sample_size,
      acceptCritical: r.accept_critical,
      acceptMajor: r.accept_major,
      rejectMajor: r.reject_major,
      acceptMinor: r.accept_minor,
      rejectMinor: r.reject_minor,
    };
  }

  // ======================================================================================
  // create
  // ======================================================================================
  private async assertInspector(userId: string, legalEntityId: string, reInspection: boolean) {
    if (reInspection) {
      if (!(await this.access.hasRole(userId, 'QC_MANAGER', { legalEntityId })))
        throw AppError.rule(
          'QA_REINSPECTION_NEEDS_QC_MANAGER',
          'A re-inspection after rework must be performed by a QC Manager (DQ 3.8)',
          { inspectorUserId: userId },
        );
      return;
    }
    const ok =
      (await this.access.hasRole(userId, 'QC_INSPECTOR', { legalEntityId })) ||
      (await this.access.hasRole(userId, 'QC_MANAGER', { legalEntityId }));
    if (!ok)
      throw AppError.rule(
        'QA_NOT_AN_INSPECTOR',
        'The inspector must hold the QC Inspector or QC Manager role',
        {
          inspectorUserId: userId,
        },
      );
  }

  private async nextNo(): Promise<string> {
    const r = await this.db.one<{ n: string }>(`SELECT nextval('qa.inspection_seq')::text AS n`);
    return `QI-${r!.n.padStart(6, '0')}`;
  }

  /** Validated PO lines with the style / size / tech pack needed for measurements. */
  private async resolveLines(v: S.InspectionIn) {
    const seen = new Set<string>();
    const out: { line: PoLineInfo; lotQty: number; styleId: string | null; sizeId: string | null }[] = [];
    for (const l of v.lines) {
      if (seen.has(l.poLineId)) throw AppError.rule('QA_DUPLICATE_LINE', 'A PO line appears twice');
      seen.add(l.poLineId);
      const line = (await this.pos.line(l.poLineId)) as unknown as PoLineInfo;
      if (out[0] && out[0].line.poId !== line.poId)
        throw AppError.rule('QA_LINES_ONE_PO', 'All lines of an inspection must belong to one PO');
      if (!INSPECTABLE.includes(line.poStatus))
        throw AppError.rule('QA_PO_NOT_INSPECTABLE', `PO ${line.poNo} is ${line.poStatus}`);
      // Release quantity ≤ lot ≤ PO line open quantity × (1 + tolerance) (spec §4.5(c)).
      const cap = Decimal.of(line.qtyOrdered)
        .sub(line.qtyCancelled)
        .mul(Decimal.of(1).add(Decimal.of(line.qtyTolerancePct).div(100)));
      const open = v.inspectionType === 'final' ? cap.sub(line.qtyReleased) : cap;
      if (Decimal.of(l.lotQty).gt(open))
        throw AppError.rule('QA_LOT_EXCEEDS_OPEN', 'The lot quantity exceeds the open PO line quantity', {
          poLineId: l.poLineId,
          lotQty: l.lotQty,
          open: open.toString(),
        });
      let styleId: string | null = null;
      let sizeId: string | null = null;
      if (line.styleColourId) {
        const [sc] = await this.styles.styleColourInfo([line.styleColourId]);
        styleId = sc?.styleId ?? null;
        sizeId = sc?.skus.find((k) => k.id === line.skuId)?.sizeId ?? null;
      }
      out.push({ line, lotQty: l.lotQty, styleId, sizeId });
    }
    return out;
  }

  async create(v: S.InspectionIn) {
    return this.db.tx(async () => {
      const me = this.access.requireUserId();
      const lines = await this.resolveLines(v);
      const head = lines[0]!.line;
      await this.access.assert('qa.inspection.perform', { legalEntityId: head.legalEntityId });
      const inspector = v.inspectorUserId ?? me;
      if (inspector !== me)
        await this.access.assert('qa.inspection.assign', { legalEntityId: head.legalEntityId });
      await this.assertInspector(inspector, head.legalEntityId, false);
      const lotQty = lines.reduce((s, l) => s + l.lotQty, 0);
      const planId = v.samplingPlanId ?? (await this.setup.defaultPlan()).id;
      const plan = await this.setup.lotPlan(planId, lotQty);
      const row = await insertRow<InspectionRow>(this.db, 'qa.inspection', {
        inspectionNo: await this.nextNo(),
        inspectionType: v.inspectionType,
        rootInspectionType: v.inspectionType,
        poId: head.poId,
        supplierId: head.supplierId,
        legalEntityId: head.legalEntityId,
        locationId: v.locationId,
        actualProductionSite: v.actualProductionSite,
        inspectorUserId: inspector,
        inspectorKind: v.inspectorKind,
        samplingPlanId: planId,
        lotQty,
        codeLetter: plan.codeLetter,
        sampleSize: plan.sampleSize,
        acceptCritical: plan.acceptCritical,
        acceptMajor: plan.acceptMajor,
        rejectMajor: plan.rejectMajor,
        acceptMinor: plan.acceptMinor,
        rejectMinor: plan.rejectMinor,
        scheduledOn: v.scheduledOn,
        notes: v.notes,
      });
      for (const l of lines)
        await insertRow(this.db, 'qa.inspection_lot', {
          inspectionId: row.id,
          poLineId: l.line.id,
          skuId: l.line.skuId,
          styleId: l.styleId,
          sizeId: l.sizeId,
          techPackId: l.line.techPackId,
          lotQty: l.lotQty,
        });
      await this.audit.record({
        action: 'create',
        subjectType: INSPECTION_SUBJECT,
        subjectId: row.id,
        after: { ...v, inspectionNo: row.inspection_no, plan },
      });
      await this.outbox.publish('qa.inspection.planned', INSPECTION_SUBJECT, row.id, {
        inspectionNo: row.inspection_no,
        inspectionType: row.inspection_type,
        poId: row.po_id,
        inspectorUserId: inspector,
        scheduledOn: v.scheduledOn ?? null,
      });
      return this.detail(row);
    });
  }

  // ======================================================================================
  // recording (inspector)
  // ======================================================================================
  /** The inspector records their own inspection; a planner (qa.inspection.assign) may correct it before submit. */
  private async loadForRecording(id: string, field: boolean): Promise<InspectionRow> {
    const row = await this.load(id, true);
    const me = this.access.requireUserId();
    if (row.inspector_user_id !== me) {
      if (field)
        throw AppError.forbidden('QA_NOT_YOUR_INSPECTION', 'This inspection is assigned to someone else');
      await this.access.assert('qa.inspection.assign', { legalEntityId: row.legal_entity_id });
    } else {
      await this.access.assert('qa.inspection.perform', { legalEntityId: row.legal_entity_id });
    }
    if (row.status !== 'planned' && row.status !== 'in_progress')
      throw AppError.rule('QA_NOT_EDITABLE', `Inspection is ${row.status}`);
    return row;
  }

  private async move(row: InspectionRow, action: InspectionAction, extra: Record<string, unknown> = {}) {
    const r = inspectionLifecycle.transition(row.status, action);
    if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
    const out = await updateRow<InspectionRow>(this.db, 'qa.inspection', row.id, {
      status: r.value,
      ...extra,
    });
    await this.audit.record({
      action: 'state_change',
      subjectType: INSPECTION_SUBJECT,
      subjectId: row.id,
      before: { status: row.status },
      after: { status: r.value, action, ...extra },
    });
    return out;
  }

  async start(id: string, field = false) {
    return this.db.tx(async () => {
      const row = await this.loadForRecording(id, field);
      const out = await this.move(row, 'start', { startedAt: new Date() });
      return this.detail(out);
    });
  }

  /**
   * ENZI Field measurement grid (spec §4.5(b)): the points of measure, spec values and tolerances for every
   * finished-goods size line of the inspection, from the PO line's released tech-pack version (DEV, AC-12).
   * Lines without a style and size (materials) are left out.
   */
  async measurementSpec(id: string) {
    const row = await this.load(id);
    const lines = [];
    for (const lot of await this.lots(row.id)) {
      if (!lot.style_id || !lot.size_id) continue;
      const t = await this.dev.measurementTolerances(
        lot.style_id,
        lot.size_id,
        lot.tech_pack_id ?? undefined,
      );
      lines.push({
        poLineId: lot.po_line_id,
        skuId: lot.sku_id,
        styleId: t.styleId,
        sizeId: t.sizeId,
        techPackId: t.techPackId,
        techPackVersionNo: t.versionNo,
        points: t.points,
      });
    }
    return { inspectionId: row.id, lines };
  }

  private async lots(inspectionId: string): Promise<LotRow[]> {
    return this.db.query<LotRow>(`SELECT * FROM qa.inspection_lot WHERE inspection_id = $1`, [inspectionId]);
  }

  private async replaceDefects(row: InspectionRow, defects: Defect[]) {
    const lots = await this.lots(row.id);
    await this.db.query(`DELETE FROM qa.defect_record WHERE inspection_id = $1`, [row.id]);
    for (const d of defects) {
      const t = await this.setup.defectType(d.defectCode, d.note);
      if (t.is_measurement)
        throw AppError.rule(
          'QA_MEASUREMENT_DEFECT_COMPUTED',
          'Measurement defects are counted from the measurement grid, not entered',
        );
      const lot = d.poLineId ? lots.find((l) => l.po_line_id === d.poLineId) : undefined;
      if (d.poLineId && !lot)
        throw AppError.rule('QA_LINE_NOT_IN_INSPECTION', 'The PO line is not part of this inspection', {
          poLineId: d.poLineId,
        });
      await insertRow(this.db, 'qa.defect_record', {
        inspectionId: row.id,
        defectTypeId: t.id,
        defectClass: d.defectClass ?? t.default_class,
        qty: d.qty,
        poLineId: d.poLineId,
        skuId: lot?.sku_id ?? undefined,
        note: d.note,
      });
    }
  }

  /**
   * AC-12 (QA side): measurements per piece are checked against the per-style, per-POM, per-size tolerance of the PO
   * line's released tech-pack version (DEV `measurementTolerances` + `evaluateMeasurements`). Spec and tolerance are
   * copied onto each result row.
   */
  private async replaceMeasurements(row: InspectionRow, pieces: Piece[]) {
    const lots = await this.lots(row.id);
    await this.db.query(`DELETE FROM qa.measurement_result WHERE inspection_id = $1`, [row.id]);
    const seen = new Set<string>();
    const tolCache = new Map<string, Awaited<ReturnType<DevService['measurementTolerances']>>>();
    for (const p of pieces) {
      const key = `${p.poLineId}:${p.pieceNo}`;
      if (seen.has(key))
        throw AppError.rule('QA_DUPLICATE_PIECE', `Piece ${p.pieceNo} of a line is given twice`, {
          poLineId: p.poLineId,
        });
      seen.add(key);
      const lot = lots.find((l) => l.po_line_id === p.poLineId);
      if (!lot)
        throw AppError.rule('QA_LINE_NOT_IN_INSPECTION', 'The PO line is not part of this inspection', {
          poLineId: p.poLineId,
        });
      if (!lot.style_id || !lot.size_id)
        throw AppError.rule('QA_LINE_NOT_MEASURABLE', 'Only finished-goods size lines can be measured', {
          poLineId: p.poLineId,
        });
      let tol = tolCache.get(lot.po_line_id);
      if (!tol) {
        tol = await this.dev.measurementTolerances(lot.style_id, lot.size_id, lot.tech_pack_id ?? undefined);
        tolCache.set(lot.po_line_id, tol);
      }
      const ev = evaluateMeasurements(
        tol.points,
        p.values.map((x) => ({ pomCode: x.pomCode, measuredCm: x.measuredCm })),
      );
      if (ev.unknownPoms.length)
        throw AppError.rule(
          'QA_UNKNOWN_POM',
          'Points of measure not in the released tech pack for this size',
          {
            poLineId: p.poLineId,
            pomCodes: ev.unknownPoms,
          },
        );
      const byPom = new Map(tol.points.map((x) => [x.pomCode, x]));
      for (const r of ev.results) {
        const spec = byPom.get(r.pomCode)!;
        await insertRow(this.db, 'qa.measurement_result', {
          inspectionId: row.id,
          poLineId: p.poLineId,
          techPackId: tol.techPackId,
          sizeId: lot.size_id,
          pieceNo: p.pieceNo,
          pomCode: r.pomCode,
          specCm: spec.specCm,
          toleranceMinusCm: spec.toleranceMinusCm,
          tolerancePlusCm: spec.tolerancePlusCm,
          measuredCm: r.measuredCm,
        });
      }
    }
  }

  /** Recount defects per class: entered defects plus one defect per out-of-tolerance garment. */
  private async recount(row: InspectionRow): Promise<InspectionRow> {
    const byClass = await this.db.query<{ defect_class: string; n: number }>(
      `SELECT defect_class, sum(qty)::int AS n FROM qa.defect_record WHERE inspection_id = $1 GROUP BY defect_class`,
      [row.id],
    );
    const ms = await this.db.query<{ po_line_id: string; piece_no: number; within_tolerance: boolean }>(
      `SELECT po_line_id, piece_no, within_tolerance FROM qa.measurement_result WHERE inspection_id = $1`,
      [row.id],
    );
    const measurementDefects = outOfTolerancePieces(
      ms.map((m) => ({ poLineId: m.po_line_id, pieceNo: m.piece_no, withinTolerance: m.within_tolerance })),
    );
    const counts = { critical: 0, major: 0, minor: 0 };
    for (const c of byClass) counts[c.defect_class as keyof typeof counts] += c.n;
    counts[await this.setup.measurementDefectClass()] += measurementDefects;
    return updateRow<InspectionRow>(this.db, 'qa.inspection', row.id, {
      criticalCount: counts.critical,
      majorCount: counts.major,
      minorCount: counts.minor,
      measurementDefects,
    });
  }

  async setDefects(id: string, v: z.infer<typeof S.DefectsIn>, field = false) {
    return this.db.tx(async () => {
      const row = await this.loadForRecording(id, field);
      await this.replaceDefects(row, v.defects);
      const out = await this.recount(row);
      await this.audit.record({
        action: 'update',
        subjectType: INSPECTION_SUBJECT,
        subjectId: id,
        after: { defects: v.defects },
      });
      return this.detail(out);
    });
  }

  async setMeasurements(id: string, v: z.infer<typeof S.MeasurementsIn>, field = false) {
    return this.db.tx(async () => {
      const row = await this.loadForRecording(id, field);
      await this.replaceMeasurements(row, v.pieces);
      const out = await this.recount(row);
      await this.audit.record({
        action: 'update',
        subjectType: INSPECTION_SUBJECT,
        subjectId: id,
        after: { pieces: v.pieces.length, measurementDefects: out.measurement_defects },
      });
      return this.detail(out);
    });
  }

  /** Evidence (DQ 3.5): a confirmed upload attached to the inspection as an inspection photo. */
  async addPhoto(id: string, v: z.infer<typeof S.PhotoIn>, field = false) {
    return this.db.tx(async () => {
      const row = await this.loadForRecording(id, field);
      const n = await this.files.countAttachments(INSPECTION_SUBJECT, row.id, 'inspection_photo');
      return this.files.attach({
        ...v,
        subjectType: INSPECTION_SUBJECT,
        subjectId: row.id,
        purpose: 'inspection_photo',
        sortOrder: n,
      });
    });
  }

  /**
   * Submit: computes the result from the band of the lot quantity (AC-11). The inspector may inspect more than the
   * sample, never fewer, and at least one photo is required as evidence [ASM DQ 3.5 "evidence on every inspection"].
   * A re-inspection must be submitted by a QC Manager (DQ 3.8, AC-13).
   */
  async submit(id: string, v: z.infer<typeof S.SubmitIn>, field = false) {
    return this.db.tx(async () => {
      const row = await this.loadForRecording(id, field);
      const me = this.access.requireUserId();
      if (row.inspector_user_id !== me)
        throw AppError.forbidden('QA_ONLY_INSPECTOR_SUBMITS', 'Only the assigned inspector can submit');
      await this.assertInspector(me, row.legal_entity_id, row.inspection_type === 're_inspection');
      if (v.defects) await this.replaceDefects(row, v.defects);
      if (v.pieces) await this.replaceMeasurements(row, v.pieces);
      const sampleInspected = v.sampleInspected ?? row.sample_size;
      if (sampleInspected < row.sample_size)
        throw AppError.rule(
          'QA_SAMPLE_TOO_SMALL',
          `At least ${row.sample_size} units must be inspected (code letter ${row.code_letter})`,
          { sampleSize: row.sample_size, sampleInspected },
        );
      if (sampleInspected > row.lot_qty)
        throw AppError.rule('QA_SAMPLE_EXCEEDS_LOT', 'More units inspected than the lot holds');
      if ((await this.files.countAttachments(INSPECTION_SUBJECT, row.id, 'inspection_photo')) === 0)
        throw AppError.rule('QA_EVIDENCE_REQUIRED', 'Attach at least one inspection photo before submitting');
      const counted = await this.recount(row);
      const result = computeResult(
        { critical: counted.critical_count, major: counted.major_count, minor: counted.minor_count },
        this.limits(counted),
      );
      const out = await this.move(counted, 'submit', {
        sampleInspected,
        computedResult: result,
        result,
        performedAt: new Date(),
        notes: v.notes ?? counted.notes,
      });
      await this.completed(out);
      if (result === 'fail') await this.raiseFailure(out);
      else if (out.parent_inspection_id) await this.resolveAncestors(out);
      return this.detail(out);
    });
  }

  private async completed(row: InspectionRow) {
    const lots = await this.lots(row.id);
    await this.outbox.publish('qa.inspection.completed', INSPECTION_SUBJECT, row.id, {
      inspectionNo: row.inspection_no,
      inspectionType: row.inspection_type,
      rootInspectionType: row.root_inspection_type,
      result: row.result,
      poId: row.po_id,
      supplierId: row.supplier_id,
      inspectorUserId: row.inspector_user_id,
      inspectorKind: row.inspector_kind,
      poLines: lots.map((l) => ({ poLineId: l.po_line_id, lotQty: l.lot_qty })),
      counts: { critical: row.critical_count, major: row.major_count, minor: row.minor_count },
    });
  }

  /** AC-13: a failed inspection raises a `failed_inspection` exception; CTL assigns the owner and deadline by rule. */
  private async raiseFailure(row: InspectionRow) {
    const po = (await this.pos.getPo(row.po_id)) as unknown as { poNo: string };
    await this.exceptions.raise({
      exceptionType: 'failed_inspection',
      sourceType: INSPECTION_SUBJECT,
      sourceId: row.id,
      title: `${row.inspection_no} ${row.inspection_type.replace('_', '-')} inspection failed for PO ${po.poNo}`,
      legalEntityId: row.legal_entity_id,
      locationId: row.location_id,
      data: {
        inspectionNo: row.inspection_no,
        poId: row.po_id,
        supplierId: row.supplier_id,
        counts: { critical: row.critical_count, major: row.major_count, minor: row.minor_count },
        failedClasses: failedClasses(
          { critical: row.critical_count, major: row.major_count, minor: row.minor_count },
          this.limits(row),
        ),
      },
    });
  }

  /** A passed re-inspection resolves the failure exceptions of the inspections it re-inspected. */
  private async resolveAncestors(row: InspectionRow) {
    let parentId = row.parent_inspection_id;
    while (parentId) {
      await this.exceptions.resolveForSource(
        'failed_inspection',
        INSPECTION_SUBJECT,
        parentId,
        'FIXED',
        `Reworked; re-inspection ${row.inspection_no} passed`,
      );
      const p = await this.db.one<{ parent_inspection_id: string | null }>(
        `SELECT parent_inspection_id FROM qa.inspection WHERE id = $1`,
        [parentId],
      );
      parentId = p?.parent_inspection_id ?? null;
    }
  }

  // ======================================================================================
  // QC Manager decisions
  // ======================================================================================
  private async loadManaged(id: string, permission: string): Promise<InspectionRow> {
    const row = await this.load(id, true);
    await this.access.assert(permission, { legalEntityId: row.legal_entity_id });
    return row;
  }

  /** A QC Manager may override the computed result with a reason; never on their own inspection (spec §4.5). */
  async overrideResult(id: string, v: z.infer<typeof S.OverrideIn>) {
    return this.db.tx(async () => {
      const row = await this.loadManaged(id, 'qa.inspection.override');
      const me = this.access.requireUserId();
      if (row.status !== 'submitted' || row.released_at)
        throw AppError.rule('QA_NOT_OVERRIDABLE', 'Only submitted, unreleased inspections can be overridden');
      if (await this.db.one(`SELECT 1 FROM qa.disposition WHERE inspection_id = $1`, [id]))
        throw AppError.rule('QA_NOT_OVERRIDABLE', 'The failed lot already has a disposition');
      if (row.inspector_user_id === me)
        throw AppError.forbidden('QA_OVERRIDE_OWN', 'You cannot override the result of your own inspection');
      if (v.result === row.result) throw AppError.rule('QA_OVERRIDE_SAME', `Result is already ${row.result}`);
      const out = await updateRow<InspectionRow>(this.db, 'qa.inspection', id, {
        result: v.result,
        resultOverriddenBy: me,
        resultOverriddenAt: new Date(),
        overrideReason: v.reason,
      });
      await this.audit.record({
        action: 'update',
        subjectType: INSPECTION_SUBJECT,
        subjectId: id,
        before: { result: row.result, computedResult: row.computed_result },
        after: { result: v.result, overrideReason: v.reason },
      });
      await this.outbox.publish('qa.inspection.result_overridden', INSPECTION_SUBJECT, id, {
        inspectionNo: row.inspection_no,
        from: row.result,
        to: v.result,
        reason: v.reason,
      });
      if (v.result === 'fail') await this.raiseFailure(out);
      else
        await this.exceptions.resolveForSource(
          'failed_inspection',
          INSPECTION_SUBJECT,
          id,
          'ACCEPTED',
          `Result overridden to pass: ${v.reason}`,
        );
      return this.detail(out);
    });
  }

  /** Release requires a final inspection (or a re-inspection of one) that passed, or an approved special use. */
  private async assertReleasable(row: InspectionRow) {
    if (row.root_inspection_type !== 'final')
      throw AppError.rule(
        'QA_RELEASE_FINAL_ONLY',
        'Only a final inspection (or its re-inspection) releases quantity',
      );
    if (row.status !== 'submitted' || row.released_at)
      throw AppError.rule(
        'QA_NOT_RELEASABLE',
        `Inspection is ${row.released_at ? 'already released' : row.status}`,
      );
    if (row.result === 'pass') return;
    const d = await this.db.one<DispositionRow>(`SELECT * FROM qa.disposition WHERE inspection_id = $1`, [
      row.id,
    ]);
    if (d?.outcome === 'special_use' && d.status === 'approved') return;
    throw AppError.rule(
      'QA_NOT_PASSED',
      'Only a passed inspection (or approved special use) can be released',
    );
  }

  /**
   * Release (DQ 4.6, AC-14): a QC Manager [ASM OD-35] releases quantity per PO line, at most the lot quantity. SRC
   * consumes `qa.lot.released` and records it on the PO line; LGX can only ship released, unshipped quantity.
   */
  async release(id: string, v: z.infer<typeof S.ReleaseIn>) {
    return this.db.tx(async () => {
      const row = await this.loadManaged(id, 'qa.release');
      await this.assertReleasable(row);
      const lots = await this.lots(id);
      const wanted = v.lines ?? lots.map((l) => ({ poLineId: l.po_line_id, qty: l.lot_qty }));
      const lines: { poLineId: string; qty: string }[] = [];
      for (const w of wanted) {
        const lot = lots.find((l) => l.po_line_id === w.poLineId);
        if (!lot)
          throw AppError.rule('QA_LINE_NOT_IN_INSPECTION', 'The PO line is not part of this inspection', {
            poLineId: w.poLineId,
          });
        if (w.qty > lot.lot_qty)
          throw AppError.rule('QA_RELEASE_EXCEEDS_LOT', 'Released quantity cannot exceed the inspected lot', {
            poLineId: w.poLineId,
            lotQty: lot.lot_qty,
            requested: w.qty,
          });
        // Check SRC's limit now so the release fails here rather than in the event handler.
        const line = (await this.pos.line(w.poLineId)) as unknown as PoLineInfo;
        const max = Decimal.of(line.qtyOrdered).mul(
          Decimal.of(1).add(Decimal.of(line.qtyTolerancePct).div(100)),
        );
        if (Decimal.of(line.qtyReleased).add(w.qty).gt(max))
          throw AppError.rule(
            'QA_RELEASE_EXCEEDS_ORDER',
            'Release would exceed the ordered quantity plus tolerance',
            {
              poLineId: w.poLineId,
              alreadyReleased: line.qtyReleased,
              requested: w.qty,
            },
          );
        if (!['approved', 'issued', 'in_production', 'partially_shipped'].includes(line.poStatus))
          throw AppError.rule('QA_PO_NOT_OPEN', `PO ${line.poNo} is ${line.poStatus}`);
        await updateRow(this.db, 'qa.inspection_lot', lot.id, { releasedQty: w.qty });
        lines.push({ poLineId: w.poLineId, qty: String(w.qty) });
      }
      const me = this.access.requireUserId();
      const out = await this.move(row, 'close', { releasedBy: me, releasedAt: new Date() });
      await this.outbox.publish('qa.lot.released', INSPECTION_SUBJECT, id, {
        lotId: id,
        inspectionId: id,
        inspectionNo: row.inspection_no,
        poId: row.po_id,
        lines,
      });
      await this.audit.record({
        action: 'update',
        subjectType: INSPECTION_SUBJECT,
        subjectId: id,
        after: { released: lines },
      });
      return this.detail(out);
    });
  }

  /**
   * Disposition of a failed lot (DQ 3.7–3.9): send back to supplier (default), rework [ASM OD-11: allowed, with a
   * mandatory re-inspection by a QC Manager], or special use, which needs SPECIAL_USE_FAILED_GOODS approval; that
   * policy is inactive until OD-34 is decided [ASM OD-34], so the request is refused with APPROVAL_POLICY_DISABLED.
   */
  async dispose(id: string, v: z.infer<typeof S.DisposeIn>) {
    return this.db.tx(async () => {
      const row = await this.loadManaged(id, 'qa.disposition.decide');
      if (row.status !== 'submitted' || row.result !== 'fail' || row.released_at)
        throw AppError.rule('QA_NOT_DISPOSABLE', 'Only a submitted, failed inspection can be disposed');
      const me = this.access.requireUserId();
      const existing = await this.db.one<DispositionRow>(
        `SELECT * FROM qa.disposition WHERE inspection_id = $1`,
        [id],
      );
      if (existing && existing.status !== 'rejected')
        throw AppError.rule('QA_ALREADY_DISPOSED', `Disposition is ${existing.outcome} (${existing.status})`);
      if (v.outcome === 'special_use' && row.root_inspection_type !== 'final')
        throw AppError.rule('QA_SPECIAL_USE_FINAL_ONLY', 'Special use applies to final-inspection lots');
      const values = {
        outcome: v.outcome,
        status: v.outcome === 'special_use' ? 'pending_approval' : 'decided',
        decidedBy: me,
        decidedAt: new Date(),
        approvalRequestId: null,
        note: v.note ?? null,
      };
      const disp = existing
        ? await updateRow<DispositionRow>(this.db, 'qa.disposition', existing.id, values)
        : await insertRow<DispositionRow>(this.db, 'qa.disposition', { ...values, inspectionId: id });
      let out = row;
      if (v.outcome === 'special_use') {
        const req = await this.approvals.request({
          policyCode: 'SPECIAL_USE_FAILED_GOODS',
          subjectType: DISPOSITION_SUBJECT,
          subjectId: disp.id,
          snapshot: {
            inspectionId: id,
            inspectionNo: row.inspection_no,
            poId: row.po_id,
            lotQty: row.lot_qty,
            counts: { critical: row.critical_count, major: row.major_count, minor: row.minor_count },
            note: v.note ?? null,
          },
          legalEntityId: row.legal_entity_id,
        });
        await updateRow(this.db, 'qa.disposition', disp.id, { approvalRequestId: req.id });
      } else {
        out = await this.move(row, 'close');
      }
      await this.audit.record({
        action: 'create',
        subjectType: DISPOSITION_SUBJECT,
        subjectId: disp.id,
        after: { inspectionId: id, ...v },
      });
      await this.outbox.publish('qa.inspection.disposed', INSPECTION_SUBJECT, id, {
        inspectionNo: row.inspection_no,
        poId: row.po_id,
        supplierId: row.supplier_id,
        outcome: v.outcome,
        poLines: (await this.lots(id)).map((l) => ({ poLineId: l.po_line_id, lotQty: l.lot_qty })),
      });
      return this.detail(out);
    });
  }

  async onSpecialUseDecided(o: ApprovalOutcome, approved: boolean) {
    const d = await getRow<DispositionRow>(this.db, 'qa.disposition', o.subjectId, 'Disposition');
    if (d.status !== 'pending_approval') return;
    await updateRow(this.db, 'qa.disposition', d.id, { status: approved ? 'approved' : 'rejected' });
    await this.audit.record({
      action: 'state_change',
      subjectType: DISPOSITION_SUBJECT,
      subjectId: d.id,
      before: { status: d.status },
      after: {
        status: approved ? 'approved' : 'rejected',
        decidedBy: o.decidedBy,
        comment: o.comment ?? null,
      },
    });
  }

  /** AC-13: after a rework disposition, a QC Manager re-inspects the same lot (DQ 3.8). */
  async reInspect(id: string, v: z.infer<typeof S.ReInspectIn>) {
    return this.db.tx(async () => {
      const parent = await this.loadManaged(id, 'qa.inspection.reinspect');
      const d = await this.db.one<DispositionRow>(`SELECT * FROM qa.disposition WHERE inspection_id = $1`, [
        id,
      ]);
      if (parent.result !== 'fail' || d?.outcome !== 'rework')
        throw AppError.rule(
          'QA_REWORK_REQUIRED',
          'Re-inspection follows a failed inspection disposed as rework',
        );
      const open = await this.db.one(
        `SELECT 1 FROM qa.inspection WHERE parent_inspection_id = $1 AND status <> 'cancelled'`,
        [id],
      );
      if (open) throw AppError.rule('QA_REINSPECTION_EXISTS', 'This lot already has a re-inspection');
      const inspector = v.inspectorUserId ?? this.access.requireUserId();
      await this.assertInspector(inspector, parent.legal_entity_id, true);
      const plan = await this.setup.lotPlan(parent.sampling_plan_id, parent.lot_qty);
      const row = await insertRow<InspectionRow>(this.db, 'qa.inspection', {
        inspectionNo: await this.nextNo(),
        inspectionType: 're_inspection',
        parentInspectionId: parent.id,
        rootInspectionType: parent.root_inspection_type,
        poId: parent.po_id,
        supplierId: parent.supplier_id,
        legalEntityId: parent.legal_entity_id,
        locationId: parent.location_id ?? undefined,
        inspectorUserId: inspector,
        inspectorKind: 'enzi_staff',
        samplingPlanId: parent.sampling_plan_id,
        lotQty: parent.lot_qty,
        codeLetter: plan.codeLetter,
        sampleSize: plan.sampleSize,
        acceptCritical: plan.acceptCritical,
        acceptMajor: plan.acceptMajor,
        rejectMajor: plan.rejectMajor,
        acceptMinor: plan.acceptMinor,
        rejectMinor: plan.rejectMinor,
        scheduledOn: v.scheduledOn,
        notes: v.notes,
      });
      for (const l of await this.lots(parent.id))
        await insertRow(this.db, 'qa.inspection_lot', {
          inspectionId: row.id,
          poLineId: l.po_line_id,
          skuId: l.sku_id,
          styleId: l.style_id,
          sizeId: l.size_id,
          techPackId: l.tech_pack_id,
          lotQty: l.lot_qty,
        });
      await this.audit.record({
        action: 'create',
        subjectType: INSPECTION_SUBJECT,
        subjectId: row.id,
        after: { reInspectionOf: parent.inspection_no, inspectorUserId: inspector },
      });
      await this.outbox.publish('qa.inspection.planned', INSPECTION_SUBJECT, row.id, {
        inspectionNo: row.inspection_no,
        inspectionType: 're_inspection',
        parentInspectionId: parent.id,
        poId: row.po_id,
        inspectorUserId: inspector,
        scheduledOn: v.scheduledOn ?? null,
      });
      return this.detail(row);
    });
  }

  async cancel(id: string, v: z.infer<typeof S.CancelIn>) {
    return this.db.tx(async () => {
      const row = await this.loadManaged(id, 'qa.inspection.assign');
      const out = await this.move(row, 'cancel', {
        notes: `${row.notes ? `${row.notes}\n` : ''}Cancelled: ${v.reason}`,
      });
      return this.detail(out);
    });
  }
}
