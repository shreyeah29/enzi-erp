import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { toApi, toApiAll } from '../db/sql.js';
import { AppError } from '../errors/app-error.js';
import { AccessService } from '../iam/access.service.js';
import { OutboxService } from '../outbox/outbox.service.js';

export interface ApprovalOutcome {
  requestId: string;
  subjectType: string;
  subjectId: string;
  snapshot: Record<string, unknown>;
  decidedBy: string;
  comment?: string | null;
}

/** A module that owns approvable documents registers one handler per subject type. Runs inside the decision tx. */
export interface ApprovalHandler {
  onApproved(o: ApprovalOutcome): Promise<void>;
  onRejected(o: ApprovalOutcome): Promise<void>;
  /**
   * Optional (spec §13.7, SECURITY_REVIEW M5): the subject's approval-relevant state. Its sha256 is stored at request
   * time and recomputed before an approval executes; if the subject changed in between, the request is cancelled
   * and the decision fails with 409 APPROVAL_SUBJECT_CHANGED. Return only fields the approver is approving (not
   * status, row_version or timestamps that the request itself changes).
   */
  snapshotSubject?(subjectId: string): Promise<unknown>;
}

/** Key-order independent JSON, so the hash does not depend on column or property order. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

export interface RequestApproval {
  policyCode: string;
  subjectType: string;
  subjectId: string;
  snapshot: Record<string, unknown>;
  legalEntityId?: string | null;
  locationId?: string | null;
  /** Optional extra rule: users who may never decide this request (e.g. the counter of a count line). */
  excludedDeciders?: string[];
  /**
   * Optional: the concrete holders of a relationship-derived ("self"-scoped) role for this document, e.g. the
   * claimant's line manager for a LINE_MANAGER step (spec §11.2 "derived from hr.employee.manager_employee_id").
   * Applies only to steps whose role has default_scope 'self', where it replaces the role check; other steps of the
   * same policy keep their normal role check. The decider still needs wf.approval.decide and maker-checker applies.
   */
  assignedDeciders?: string[];
}

interface RequestRow {
  id: string;
  policy_id: string;
  subject_type: string;
  subject_id: string;
  subject_snapshot: Record<string, unknown>;
  legal_entity_id: string | null;
  location_id: string | null;
  requested_by: string;
  status: string;
  current_step: number;
  subject_hash: string | null;
}

/**
 * Approval engine (spec §4.1 wf, §11.4). Policies name roles or users per ordered step. Maker-checker: the requester
 * can never decide their own request (AC-03); the attempt is audited. Approval authority = the step targets you AND
 * you hold the role in a scope covering the document.
 */
@Injectable()
export class ApprovalService {
  private readonly handlers = new Map<string, ApprovalHandler>();

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  registerHandler(subjectType: string, h: ApprovalHandler): void {
    if (this.handlers.has(subjectType)) throw new Error(`Duplicate approval handler for ${subjectType}`);
    this.handlers.set(subjectType, h);
  }

  async request(r: RequestApproval): Promise<{ id: string; status: string }> {
    const requester = RequestContext.userId();
    if (!requester)
      throw AppError.forbidden('APPROVAL_REQUESTER_REQUIRED', 'Approvals must be requested by a user');
    return this.db.tx(async () => {
      const policy = await this.db.one<{ id: string; active: boolean }>(
        `SELECT id, active FROM wf.approval_policy WHERE code = $1`,
        [r.policyCode],
      );
      if (!policy)
        throw AppError.rule('APPROVAL_POLICY_MISSING', `Approval policy ${r.policyCode} is not configured`);
      if (!policy.active)
        throw AppError.rule('APPROVAL_POLICY_DISABLED', `Approval policy ${r.policyCode} is disabled`);
      const step = await this.db.one<{ timeout_hours: number | null }>(
        `SELECT timeout_hours FROM wf.approval_policy_step WHERE policy_id = $1 AND step_no = 1`,
        [policy.id],
      );
      if (!step) throw AppError.rule('APPROVAL_POLICY_EMPTY', `Approval policy ${r.policyCode} has no steps`);
      const id = uuidv7();
      const subjectHash = await this.subjectHash(r.subjectType, r.subjectId);
      await this.db.query(
        `INSERT INTO wf.approval_request (id, policy_id, subject_type, subject_id, subject_snapshot, legal_entity_id, location_id,
           requested_by, step_due_at, created_by, updated_by, subject_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $9::int IS NULL THEN NULL ELSE now() + make_interval(hours => $9::int) END, $8, $8, $10)`,
        [
          id,
          policy.id,
          r.subjectType,
          r.subjectId,
          JSON.stringify({
            ...r.snapshot,
            _excluded: r.excludedDeciders ?? [],
            ...(r.assignedDeciders?.length ? { _assigned: r.assignedDeciders } : {}),
          }),
          r.legalEntityId ?? null,
          r.locationId ?? null,
          requester,
          step.timeout_hours,
          subjectHash,
        ],
      );
      await this.audit.record({
        action: 'create',
        subjectType: 'wf.approval_request',
        subjectId: id,
        after: { policy: r.policyCode, subjectType: r.subjectType, subjectId: r.subjectId },
      });
      await this.outbox.publish('wf.approval.requested', 'wf.approval_request', id, {
        policyCode: r.policyCode,
        subjectType: r.subjectType,
        subjectId: r.subjectId,
      });
      return { id, status: 'pending' };
    });
  }

  async decide(
    requestId: string,
    decision: 'approve' | 'reject',
    comment?: string | null,
    channel: 'web' | 'email_link' | 'whatsapp_link' | 'mobile' = 'web',
  ) {
    const userId = this.access.requireUserId();
    if (decision === 'reject' && !comment?.trim())
      throw AppError.badRequest('COMMENT_REQUIRED', 'A comment is required to reject');
    if (decision === 'approve') await this.cancelIfSubjectChanged(requestId);
    return this.db.tx(async () => {
      const req = await this.db.one<RequestRow>(
        `SELECT * FROM wf.approval_request WHERE id = $1 FOR UPDATE`,
        [requestId],
      );
      if (!req) throw AppError.notFound('Approval request', requestId);
      if (req.status !== 'pending')
        throw AppError.conflict('APPROVAL_NOT_PENDING', `Request is ${req.status}`);
      const excluded = (req.subject_snapshot._excluded as string[] | undefined) ?? [];
      if (req.requested_by === userId || excluded.includes(userId)) {
        await this.audit.recordDetached({
          action: 'denied',
          subjectType: 'wf.approval_request',
          subjectId: requestId,
          after: { reason: 'maker_checker', decision },
        });
        throw AppError.forbidden(
          'WF_MAKER_CHECKER',
          'You cannot decide a request you raised (maker-checker)',
        );
      }
      const step = await this.db.one<{
        approver_role_id: string | null;
        approver_user_id: string | null;
        min_approvals: number;
        role_code: string | null;
        role_scope: string | null;
      }>(
        `SELECT s.approver_role_id, s.approver_user_id, s.min_approvals, r.code AS role_code, r.default_scope AS role_scope
         FROM wf.approval_policy_step s LEFT JOIN iam.role r ON r.id = s.approver_role_id
         WHERE s.policy_id = $1 AND s.step_no = $2`,
        [req.policy_id, req.current_step],
      );
      if (!step) throw AppError.rule('APPROVAL_POLICY_EMPTY', 'Approval step is not configured');
      const target = { legalEntityId: req.legal_entity_id, locationId: req.location_id };
      const assigned =
        step.role_scope === 'self' ? (req.subject_snapshot._assigned as string[] | undefined) : undefined;
      const eligible = assigned
        ? assigned.includes(userId)
        : step.approver_user_id
          ? step.approver_user_id === userId
          : await this.access.hasRole(userId, step.role_code!, target);
      if (!eligible || !(await this.access.can('wf.approval.decide', target))) {
        await this.audit.recordDetached({
          action: 'denied',
          subjectType: 'wf.approval_request',
          subjectId: requestId,
          after: { reason: 'not_approver', decision },
        });
        throw AppError.forbidden('WF_NOT_APPROVER', 'You are not an approver for this step');
      }
      await this.db.query(
        `INSERT INTO wf.approval_decision (id, request_id, step_no, decided_by, decision, comment, channel) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [uuidv7(), requestId, req.current_step, userId, decision, comment ?? null, channel],
      );
      const snapshot = { ...req.subject_snapshot };
      delete snapshot._excluded;
      delete snapshot._assigned;
      const outcome: ApprovalOutcome = {
        requestId,
        subjectType: req.subject_type,
        subjectId: req.subject_id,
        snapshot,
        decidedBy: userId,
        comment: comment ?? null,
      };
      const handler = this.handlers.get(req.subject_type);
      let status = 'pending';
      if (decision === 'reject') {
        status = 'rejected';
      } else {
        const count = await this.db.one<{ n: string }>(
          `SELECT count(*) AS n FROM wf.approval_decision WHERE request_id = $1 AND step_no = $2 AND decision = 'approve'`,
          [requestId, req.current_step],
        );
        if (Number(count?.n) >= step.min_approvals) {
          const next = await this.db.one<{ step_no: number; timeout_hours: number | null }>(
            `SELECT step_no, timeout_hours FROM wf.approval_policy_step WHERE policy_id = $1 AND step_no > $2 ORDER BY step_no LIMIT 1`,
            [req.policy_id, req.current_step],
          );
          if (next) {
            await this.db.query(
              `UPDATE wf.approval_request SET current_step = $2, step_due_at = CASE WHEN $3::int IS NULL THEN NULL ELSE now() + make_interval(hours => $3::int) END,
                 updated_at = now(), updated_by = $4, row_version = row_version + 1 WHERE id = $1`,
              [requestId, next.step_no, next.timeout_hours, userId],
            );
          } else status = 'approved';
        }
      }
      if (status !== 'pending') {
        await this.db.query(
          `UPDATE wf.approval_request SET status = $2, decided_at = now(), updated_at = now(), updated_by = $3, row_version = row_version + 1 WHERE id = $1`,
          [requestId, status, userId],
        );
        if (handler)
          await (status === 'approved' ? handler.onApproved(outcome) : handler.onRejected(outcome));
        await this.outbox.publish('wf.approval.decided', 'wf.approval_request', requestId, {
          subjectType: req.subject_type,
          subjectId: req.subject_id,
          status,
          decidedBy: userId,
        });
      }
      await this.audit.record({
        action: decision === 'approve' ? 'approve' : 'reject',
        subjectType: 'wf.approval_request',
        subjectId: requestId,
        after: { status, step: req.current_step, comment },
      });
      return { id: requestId, status };
    });
  }

  private async subjectHash(subjectType: string, subjectId: string): Promise<string | null> {
    const snap = this.handlers.get(subjectType)?.snapshotSubject;
    if (!snap) return null;
    return createHash('sha256')
      .update(canonicalJson(await snap(subjectId)))
      .digest('hex');
  }

  /**
   * M5: before an approval executes, the subject must still be what was submitted. On a mismatch the request is
   * cancelled (in its own transaction, so the cancellation survives the error) and the decision fails with 409.
   * Checked again inside the decision transaction for a change that lands between the two reads.
   */
  private async cancelIfSubjectChanged(requestId: string) {
    const changed = async (lock: boolean) => {
      const req = await this.db.one<RequestRow>(
        `SELECT * FROM wf.approval_request WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
        [requestId],
      );
      if (!req || req.status !== 'pending' || !req.subject_hash) return null;
      const now = await this.subjectHash(req.subject_type, req.subject_id);
      return now !== null && now !== req.subject_hash.trim() ? req : null;
    };
    const stale = this.db.inTransaction ? await changed(true) : await this.db.tx(() => changed(true));
    if (!stale) return;
    const cancel = async () => {
      await this.cancelInternal(stale.id, 'subject_changed');
      await this.outbox.publish('wf.approval.decided', 'wf.approval_request', stale.id, {
        subjectType: stale.subject_type,
        subjectId: stale.subject_id,
        status: 'cancelled',
        reason: 'subject_changed',
      });
    };
    // Outside a surrounding transaction the cancellation commits on its own; inside one (a module's own decide
    // wrapper) it is rolled back with the error, and the next attempt fails the same way.
    if (this.db.inTransaction) await cancel();
    else await this.db.tx(cancel);
    throw AppError.conflict(
      'APPROVAL_SUBJECT_CHANGED',
      'The document changed after it was submitted for approval; the request was cancelled. Submit it again.',
      { requestId: stale.id },
    );
  }

  async cancel(requestId: string) {
    const userId = this.access.requireUserId();
    return this.db.tx(async () => {
      const req = await this.db.one<RequestRow>(
        `SELECT * FROM wf.approval_request WHERE id = $1 FOR UPDATE`,
        [requestId],
      );
      if (!req) throw AppError.notFound('Approval request', requestId);
      if (req.status !== 'pending')
        throw AppError.conflict('APPROVAL_NOT_PENDING', `Request is ${req.status}`);
      if (req.requested_by !== userId)
        throw AppError.forbidden('WF_NOT_REQUESTER', 'Only the requester can withdraw a request');
      await this.cancelInternal(requestId);
      return { id: requestId, status: 'cancelled' };
    });
  }

  /** Used by modules when the subject changes after the request (the approved snapshot would be stale). */
  async cancelPendingFor(subjectType: string, subjectId: string): Promise<void> {
    const rows = await this.db.query<{ id: string }>(
      `SELECT id FROM wf.approval_request WHERE subject_type = $1 AND subject_id = $2 AND status = 'pending' FOR UPDATE`,
      [subjectType, subjectId],
    );
    for (const r of rows) await this.cancelInternal(r.id);
  }

  private async cancelInternal(id: string, reason?: string) {
    await this.db.query(
      `UPDATE wf.approval_request SET status = 'cancelled', decided_at = now(), updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
      [id],
    );
    await this.audit.record({
      action: 'state_change',
      subjectType: 'wf.approval_request',
      subjectId: id,
      after: { status: 'cancelled', ...(reason ? { reason } : {}) },
    });
  }

  async get(id: string) {
    const r = await this.db.one(
      `SELECT ar.*, p.code AS policy_code FROM wf.approval_request ar JOIN wf.approval_policy p ON p.id = ar.policy_id WHERE ar.id = $1`,
      [id],
    );
    if (!r) throw AppError.notFound('Approval request', id);
    const decisions = await this.db.query(
      `SELECT * FROM wf.approval_decision WHERE request_id = $1 ORDER BY decided_at`,
      [id],
    );
    return { ...toApi(r), decisions: toApiAll(decisions) };
  }

  /** Pending requests the current user may decide now (their inbox). */
  async inbox() {
    const userId = this.access.requireUserId();
    const rows = await this.db.query<
      Record<string, unknown> & {
        role_code: string | null;
        role_scope: string | null;
        approver_user_id: string | null;
        legal_entity_id: string | null;
        location_id: string | null;
        requested_by: string;
      }
    >(
      `SELECT ar.*, p.code AS policy_code, r.code AS role_code, r.default_scope AS role_scope, s.approver_user_id
       FROM wf.approval_request ar
       JOIN wf.approval_policy p ON p.id = ar.policy_id
       JOIN wf.approval_policy_step s ON s.policy_id = ar.policy_id AND s.step_no = ar.current_step
       LEFT JOIN iam.role r ON r.id = s.approver_role_id
       WHERE ar.status = 'pending' AND ar.requested_by <> $1
         AND NOT EXISTS (SELECT 1 FROM wf.approval_decision d WHERE d.request_id = ar.id AND d.step_no = ar.current_step AND d.decided_by = $1)
       ORDER BY ar.created_at`,
      [userId],
    );
    const out = [];
    for (const r of rows) {
      const target = { legalEntityId: r.legal_entity_id, locationId: r.location_id };
      const assigned =
        r.role_scope === 'self'
          ? ((r.subject_snapshot as Record<string, unknown> | null)?._assigned as string[] | undefined)
          : undefined;
      const ok = assigned
        ? assigned.includes(userId)
        : r.approver_user_id
          ? r.approver_user_id === userId
          : await this.access.hasRole(userId, r.role_code!, target);
      if (ok) out.push(toApi(r));
    }
    return out;
  }

  async mine() {
    const userId = this.access.requireUserId();
    return toApiAll(
      await this.db.query(
        `SELECT ar.*, p.code AS policy_code FROM wf.approval_request ar JOIN wf.approval_policy p ON p.id = ar.policy_id
         WHERE ar.requested_by = $1 ORDER BY ar.created_at DESC LIMIT 200`,
        [userId],
      ),
    );
  }

  async latestFor(
    subjectType: string,
    subjectId: string,
  ): Promise<{ id: string; status: string; policyCode: string } | undefined> {
    const r = await this.db.one<{ id: string; status: string; policy_code: string }>(
      `SELECT ar.id, ar.status, p.code AS policy_code FROM wf.approval_request ar JOIN wf.approval_policy p ON p.id = ar.policy_id
       WHERE subject_type = $1 AND subject_id = $2 ORDER BY ar.created_at DESC LIMIT 1`,
      [subjectType, subjectId],
    );
    return r ? { id: r.id, status: r.status, policyCode: r.policy_code } : undefined;
  }

  /** Escalation job: overdue steps raise an event (CTL turns it into an exception / notification). */
  async escalateOverdue(): Promise<number> {
    const rows = await this.db.query<{ id: string; subject_type: string; subject_id: string }>(
      `UPDATE wf.approval_request SET step_due_at = NULL WHERE status = 'pending' AND step_due_at < now()
       RETURNING id, subject_type, subject_id`,
    );
    for (const r of rows) {
      await this.outbox.publish('wf.approval.overdue', 'wf.approval_request', r.id, {
        subjectType: r.subject_type,
        subjectId: r.subject_id,
      });
    }
    return rows.length;
  }
}
