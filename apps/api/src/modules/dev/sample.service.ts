import { Inject, Injectable } from '@nestjs/common';
import { StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { StyleService } from '../pim/index.js';
import { DevService } from './dev.service.js';
import type * as S from './dev.schemas.js';

export type SampleStatus =
  'requested' | 'received' | 'under_review' | 'approved' | 'changes_required' | 'rejected';
type SampleAction = 'receive' | 'review_pending' | 'require_changes' | 'approve' | 'reject';
const REVIEWABLE: SampleStatus[] = ['received', 'under_review', 'changes_required'];

/** Sample lifecycle (spec §5.6, §6.2). Status after a review is derived from the latest designer and founder reviews. */
export const sampleLifecycle = new StateMachine<SampleStatus, SampleAction>('sample', {
  receive: { from: ['requested'], to: 'received' },
  review_pending: { from: REVIEWABLE, to: 'under_review' },
  require_changes: { from: REVIEWABLE, to: 'changes_required' },
  approve: { from: REVIEWABLE, to: 'approved' },
  reject: { from: REVIEWABLE, to: 'rejected' },
});

/** [ASM OD-18] Stages proto → fit → pre_production; the pre-production sample gates bulk. */
export const GATING_SAMPLE_TYPE = 'pre_production';

const REVIEW_ROLE = {
  designer: { roleCode: 'DESIGNER', permission: 'dev.sample.review.designer', code: 'DEV_NOT_DESIGNER' },
  founder: { roleCode: 'FOUNDER', permission: 'dev.sample.review.founder', code: 'DEV_NOT_FOUNDER' },
} as const;

interface SampleRow {
  id: string;
  sample_no: string;
  style_colour_id: string;
  supplier_id: string;
  sample_type: string;
  gates_bulk: boolean;
  tech_pack_id: string;
  status: SampleStatus;
  requested_on: string | Date;
}
interface ReviewRow {
  id: string;
  reviewer_role: 'designer' | 'founder';
  reviewer_id: string;
  decision: 'approved' | 'changes_required' | 'rejected';
  comments: string | null;
}

/** Derive the sample status from the latest review per role (spec §4.3 (c), §6.2 failure paths). */
export function decideSampleAction(reviews: Pick<ReviewRow, 'reviewer_role' | 'decision'>[]): SampleAction {
  const d = reviews.find((r) => r.reviewer_role === 'designer')?.decision;
  const f = reviews.find((r) => r.reviewer_role === 'founder')?.decision;
  if (d === 'rejected' || f === 'rejected') return 'reject';
  if (d === 'approved' && f === 'approved') return 'approve';
  if (d === 'changes_required' || f === 'changes_required') return 'require_changes';
  return 'review_pending';
}

/** Samples, two-party reviews and the bulk-approval gate (spec §4.3, §5.6, §6.2 W1). */
@Injectable()
export class SampleService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(DevService) private readonly dev: DevService,
  ) {}

  /** Sample tracker (spec §4.3 (e)): by stage and status, with days outstanding for open samples. */
  async list(q: z.infer<typeof S.SampleListQuery>) {
    const p: unknown[] = [];
    const where: string[] = ['true'];
    if (q.status === 'open')
      where.push(`s.status IN ('requested','received','under_review','changes_required')`);
    else if (q.status) where.push(`s.status = $${p.push(q.status)}`);
    if (q.sampleType) where.push(`s.sample_type = $${p.push(q.sampleType)}`);
    if (q.styleColourId) where.push(`s.style_colour_id = $${p.push(q.styleColourId)}`);
    if (q.supplierId) where.push(`s.supplier_id = $${p.push(q.supplierId)}`);
    if (q.styleId) where.push(`t.style_id = $${p.push(q.styleId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT s.*, t.style_id, t.version_no AS tech_pack_version,
           CASE WHEN s.status IN ('approved','rejected') THEN NULL ELSE current_date - s.requested_on END AS days_outstanding,
           (s.status = 'requested' AND s.due_on IS NOT NULL AND s.due_on < current_date) AS overdue,
           (SELECT decision FROM dev.sample_review r WHERE r.sample_id = s.id AND r.reviewer_role = 'designer') AS designer_decision,
           (SELECT decision FROM dev.sample_review r WHERE r.sample_id = s.id AND r.reviewer_role = 'founder') AS founder_decision
         FROM dev.sample s JOIN dev.tech_pack t ON t.id = s.tech_pack_id
         WHERE ${where.join(' AND ')} ORDER BY s.requested_on, s.sample_no LIMIT $${p.length}`,
        p,
      ),
    );
  }

  /** Approval backlog for the founder (spec §4.3 (e)): reviewable samples without an approved founder review. */
  async founderBacklog() {
    return toApiAll(
      await this.db.query(
        `SELECT s.id, s.sample_no, s.sample_type, s.gates_bulk, s.status, s.style_colour_id, s.received_on,
           current_date - coalesce(s.received_on, s.requested_on) AS days_waiting,
           d.decision AS designer_decision, f.decision AS founder_decision
         FROM dev.sample s
         LEFT JOIN dev.sample_review d ON d.sample_id = s.id AND d.reviewer_role = 'designer'
         LEFT JOIN dev.sample_review f ON f.sample_id = s.id AND f.reviewer_role = 'founder'
         WHERE s.status IN ('received','under_review','changes_required') AND (f.decision IS NULL OR f.decision <> 'approved')
         ORDER BY (d.decision = 'approved') DESC NULLS LAST, s.gates_bulk DESC, coalesce(s.received_on, s.requested_on)
         LIMIT 500`,
      ),
    );
  }

  async get(id: string) {
    const s = await getRow<SampleRow>(this.db, 'dev.sample', id, 'Sample');
    const reviews = await this.db.query(
      `SELECT r.*, u.display_name AS reviewer_name FROM dev.sample_review r JOIN iam."user" u ON u.id = r.reviewer_id
       WHERE r.sample_id = $1 ORDER BY r.reviewer_role`,
      [id],
    );
    const comments = await this.db.query(
      `SELECT c.*, u.display_name AS by_name FROM dev.sample_comment c LEFT JOIN iam."user" u ON u.id = c.by_user_id
       WHERE c.sample_id = $1 ORDER BY c.at, c.id`,
      [id],
    );
    return {
      ...toApi(s),
      allowedActions: sampleLifecycle.allowedActions(s.status),
      reviews: toApiAll(reviews),
      comments: toApiAll(comments),
      photos: await this.files.attachments('dev.sample', id),
    };
  }

  async create(v: z.infer<typeof S.SampleIn>) {
    const sc = await this.styles.styleColour(v.styleColourId);
    if (sc.status === 'discontinued' || sc.styleStatus === 'discontinued')
      throw AppError.rule('DEV_STYLE_DISCONTINUED', 'The style or colourway is discontinued');
    // §6.2 validation: the sampled tech-pack version must be the released one.
    const tp = await this.dev.releasedTechPack(sc.styleId);
    if (!tp)
      throw AppError.rule(
        'DEV_NO_RELEASED_TECH_PACK',
        'Release a tech pack for the style before requesting samples',
      );
    return this.db.tx(async () => {
      if (v.revisionOfSampleId) {
        const prev = await getRow<SampleRow>(this.db, 'dev.sample', v.revisionOfSampleId, 'Sample');
        if (prev.style_colour_id !== v.styleColourId)
          throw AppError.rule('DEV_REVISION_OTHER_COLOUR', 'A revision must be for the same colourway');
        if (!['changes_required', 'rejected'].includes(prev.status))
          throw AppError.rule(
            'DEV_REVISION_NOT_NEEDED',
            `Sample ${prev.sample_no} is ${prev.status}; revisions follow changes_required or rejected`,
          );
      }
      // [ASM] Supplier existence is not checked here: the SRC supplier master is owned by another module and has no
      // public read service yet. The SRC migration adds the foreign key.
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('dev.sample_seq')::text AS n`);
      const row = await insertRow<SampleRow>(this.db, 'dev.sample', {
        sampleNo: `SMP-${seq!.n.padStart(6, '0')}`,
        styleColourId: v.styleColourId,
        supplierId: v.supplierId,
        sampleType: v.sampleType,
        gatesBulk: v.sampleType === GATING_SAMPLE_TYPE,
        techPackId: tp.id,
        revisionOfSampleId: v.revisionOfSampleId,
        quantity: v.quantity,
        requestedOn: v.requestedOn,
        dueOn: v.dueOn,
        instructions: v.instructions,
        status: 'requested',
      });
      await this.audit.record({ action: 'create', subjectType: 'dev.sample', subjectId: row.id, after: row });
      return toApi(row);
    });
  }

  async update(id: string, v: z.infer<typeof S.SamplePatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await lockRow<SampleRow>(this.db, 'dev.sample', id, 'Sample');
      if (before.status !== 'requested')
        throw AppError.rule(
          'DEV_SAMPLE_LOCKED',
          `Sample is ${before.status}; only requested samples can change`,
        );
      const row = await updateRow(this.db, 'dev.sample', id, v, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'dev.sample',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  async receive(id: string, v: z.infer<typeof S.ReceiveIn>) {
    return this.db.tx(async () => {
      const s = await lockRow<SampleRow>(this.db, 'dev.sample', id, 'Sample');
      const r = sampleLifecycle.transition(s.status, 'receive');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      const receivedOn = v.receivedOn ?? new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
      const row = await updateRow(this.db, 'dev.sample', id, { status: r.value, receivedOn });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'dev.sample',
        subjectId: id,
        before: { status: s.status },
        after: { status: r.value, receivedOn },
      });
      return toApi(row);
    });
  }

  private async deny(sampleId: string, reason: string, role: string) {
    await this.audit.recordDetached({
      action: 'denied',
      subjectType: 'dev.sample',
      subjectId: sampleId,
      after: { reason, role },
    });
  }

  /**
   * Designer or founder review (spec §4.3 (c), §11.4). The reviewer must hold the role and its permission, and the
   * same person can never make both reviews. When both are approved on a bulk-gating sample, the colourway is
   * bulk-approved in PIM in the same transaction (spec §5.6 "Bulk-approval rule").
   */
  async review(id: string, v: S.ReviewIn) {
    const me = this.access.requireUserId();
    const rule = REVIEW_ROLE[v.role];
    if (v.decision !== 'approved' && !v.comments?.trim())
      throw AppError.badRequest('COMMENT_REQUIRED', 'Comments are required unless the sample is approved');
    if (!(await this.access.hasRole(me, rule.roleCode)) || !(await this.access.can(rule.permission))) {
      await this.deny(id, 'reviewer_role', v.role);
      throw AppError.forbidden(rule.code, `The ${v.role} review must be made by a ${rule.roleCode} user`);
    }
    return this.db.tx(async () => {
      const s = await lockRow<SampleRow>(this.db, 'dev.sample', id, 'Sample');
      if (!REVIEWABLE.includes(s.status))
        throw AppError.rule('DEV_SAMPLE_NOT_REVIEWABLE', `Sample is ${s.status}`, { status: s.status });
      const existing = await this.db.query<ReviewRow>(
        `SELECT * FROM dev.sample_review WHERE sample_id = $1`,
        [id],
      );
      const other = existing.find((r) => r.reviewer_role !== v.role);
      if (other && other.reviewer_id === me) {
        await this.deny(id, 'same_reviewer', v.role);
        throw AppError.forbidden(
          'DEV_SAME_REVIEWER',
          'The designer review and the founder review must be made by different people',
        );
      }
      const mine = existing.find((r) => r.reviewer_role === v.role);
      const values = {
        reviewerId: me,
        decision: v.decision,
        comments: v.comments?.trim() || null,
        reviewedAt: new Date(),
      };
      const review = mine
        ? await updateRow<ReviewRow>(this.db, 'dev.sample_review', mine.id, values)
        : await insertRow<ReviewRow>(this.db, 'dev.sample_review', {
            sampleId: id,
            reviewerRole: v.role,
            ...values,
          });
      await this.audit.record({
        action: v.decision === 'approved' ? 'approve' : v.decision === 'rejected' ? 'reject' : 'update',
        subjectType: 'dev.sample_review',
        subjectId: review.id,
        before: mine ?? null,
        after: review,
      });

      const reviews = [...existing.filter((r) => r.reviewer_role !== v.role), review];
      const action = decideSampleAction(reviews);
      const t = sampleLifecycle.transition(s.status, action);
      if (!t.ok) throw AppError.rule(t.code, t.message, t.details);
      let bulkApproved = false;
      if (t.value === 'approved') {
        const ids = new Set(reviews.map((r) => r.reviewer_id));
        if (ids.size !== 2)
          throw AppError.forbidden('DEV_SAME_REVIEWER', 'Both reviews were made by the same person');
        if (s.gates_bulk) {
          const tp = await this.dev.releasedTechPack(
            (await this.styles.styleColour(s.style_colour_id)).styleId,
          );
          if (tp?.id !== s.tech_pack_id)
            throw AppError.rule(
              'DEV_TECH_PACK_NOT_RELEASED',
              'The sampled tech-pack version is no longer the released one; request a new sample',
            );
          await this.styles.setBulkApproved(s.style_colour_id, true, s.id);
          bulkApproved = true;
        }
      }
      if (t.value !== s.status) {
        const closed = t.value === 'approved' || t.value === 'rejected';
        await updateRow(this.db, 'dev.sample', id, {
          status: t.value,
          closedAt: closed ? new Date() : undefined,
        });
        await this.audit.record({
          action: 'state_change',
          subjectType: 'dev.sample',
          subjectId: id,
          before: { status: s.status },
          after: { status: t.value },
        });
      }
      await this.outbox.publish('dev.sample.reviewed', 'dev.sample', id, {
        sampleId: id,
        sampleNo: s.sample_no,
        styleColourId: s.style_colour_id,
        reviewerRole: v.role,
        decision: v.decision,
        status: t.value,
      });
      if (bulkApproved)
        await this.outbox.publish('dev.style_colour.bulk_approved', 'pim.style_colour', s.style_colour_id, {
          styleColourId: s.style_colour_id,
          sampleId: id,
        });
      return { ...(await this.get(id)), bulkApproved };
    });
  }

  async comment(id: string, body: string) {
    return this.db.tx(async () => {
      await getRow(this.db, 'dev.sample', id, 'Sample');
      await insertRow(
        this.db,
        'dev.sample_comment',
        { sampleId: id, body, byUserId: RequestContext.userId() },
        { standard: false },
      );
      return this.get(id);
    });
  }

  /** Sample photos through FilesService. [ASM] stored with attachment purpose `inspection_photo` (no sample purpose exists). */
  async addPhoto(id: string, v: z.infer<typeof S.AttachFileIn>) {
    await getRow(this.db, 'dev.sample', id, 'Sample');
    return this.files.attach({
      fileId: v.fileId,
      subjectType: 'dev.sample',
      subjectId: id,
      purpose: 'inspection_photo',
      caption: v.caption,
      capturedAt: v.capturedAt,
      sortOrder: 0,
    });
  }

  /** §6.2 reversal: the Founder may revoke bulk approval while no PO line for the colour is approved (PIM enforces). */
  async revokeBulkApproval(styleColourId: string, note: string) {
    return this.db.tx(async () => {
      const sc = await this.styles.styleColour(styleColourId);
      if (!sc.bulkApproved)
        throw AppError.rule('DEV_NOT_BULK_APPROVED', 'The colourway is not bulk-approved');
      await this.styles.setBulkApproved(styleColourId, false);
      await this.audit.record({
        action: 'state_change',
        subjectType: 'pim.style_colour',
        subjectId: styleColourId,
        before: { bulkApproved: true, sampleId: sc.bulkApprovalSampleId },
        after: { bulkApproved: false, note },
      });
      return { styleColourId, bulkApproved: false };
    });
  }
}
