import { Inject, Injectable } from '@nestjs/common';
import { StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { type ApprovalOutcome, ApprovalService } from '../../platform/wf/approval.service.js';
import type * as S from './crm.schemas.js';
import { CustomerService } from './customer.service.js';
import { LoyaltyService, type MembershipRow } from './loyalty.service.js';
import { OtpService } from './otp.service.js';

type DelStatus = 'received' | 'verified' | 'completed' | 'rejected';
export const DeletionMachine = new StateMachine<DelStatus, 'verify' | 'execute' | 'reject'>(
  'Deletion request',
  {
    verify: { from: ['received'], to: 'verified' },
    execute: { from: ['verified'], to: 'completed' },
    reject: { from: ['received', 'verified'], to: 'rejected' },
  },
);

type MergeStatus = 'requested' | 'completed' | 'rejected';
export const MergeMachine = new StateMachine<MergeStatus, 'complete' | 'reject'>('Customer merge', {
  complete: { from: ['requested'], to: 'completed' },
  reject: { from: ['requested'], to: 'rejected' },
});

interface DelRow {
  id: string;
  customer_id: string;
  status: DelStatus;
}

export const MERGE_SUBJECT = 'crm.customer_merge';

/** What is kept after anonymisation (OD-50 default: anonymise PII, keep invoice-required fields). */
export const RETAINED_FIELDS_NOTE =
  'CRM keeps the customer number, memberships, points ledger, consent history and transaction references with an ' +
  'anonymised customer. Tax invoices and credit notes keep the buyer details printed on them for 8 years from the ' +
  'end of the fiscal year (§13.4, [ASM OD-50]).';

/**
 * Customer data deletion (spec §4.14, §13.4, AC-47) and duplicate merges (§4.14 c).
 * Deletion: received → verified (identity checked by OTP to the customer's phone, a document or in person) →
 * completed (PII anonymised, membership closed, live points forfeited, issued offers expired). Merges need
 * CUSTOMER_MERGE approval (CRM admin); the approval moves addresses, membership and live points to the survivor.
 */
@Injectable()
export class PrivacyService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
    @Inject(OtpService) private readonly otp: OtpService,
  ) {}

  // ---------- deletion requests ----------

  async listDeletions(q: z.infer<typeof S.DeletionListQuery>) {
    return toApiAll(
      await this.db.query(
        `SELECT d.*, c.customer_no FROM crm.deletion_request d JOIN crm.customer c ON c.id = d.customer_id
         WHERE ($1::text IS NULL OR d.status = $1) ORDER BY d.requested_at DESC LIMIT $2`,
        [q.status ?? null, q.limit],
      ),
    );
  }

  async getDeletion(id: string) {
    const d = await getRow<DelRow>(this.db, 'crm.deletion_request', id, 'Deletion request');
    return { ...toApi(d), allowedActions: DeletionMachine.allowedActions(d.status) };
  }

  async createDeletion(v: z.infer<typeof S.DeletionIn>) {
    return this.db.tx(async () => {
      const c = await this.customers.row(v.customerId);
      if (c.status === 'anonymised')
        throw AppError.rule('CRM_ALREADY_ANONYMISED', 'The customer data was already deleted');
      if (
        await this.db.one(
          `SELECT 1 FROM crm.deletion_request WHERE customer_id = $1 AND status IN ('received','verified')`,
          [c.id],
        )
      )
        throw AppError.conflict('CRM_DELETION_OPEN', 'An open deletion request exists for this customer');
      const row = await insertRow<DelRow>(this.db, 'crm.deletion_request', {
        customerId: c.id,
        requestChannel: v.requestChannel,
        note: v.note ?? null,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'crm.deletion_request',
        subjectId: row.id,
        after: { customerId: c.id, requestChannel: v.requestChannel },
      });
      return this.getDeletion(row.id);
    });
  }

  /** Send an OTP to the customer's phone to verify the requester's identity. */
  async sendDeletionOtp(id: string) {
    const d = await getRow<DelRow>(this.db, 'crm.deletion_request', id, 'Deletion request');
    if (d.status !== 'received')
      throw AppError.conflict('CRM_INVALID_TRANSITION', `The request is ${d.status}`);
    const phone = (await this.customers.contact(d.customer_id)).phone;
    if (!phone) throw AppError.rule('CRM_NO_PHONE', 'The customer has no phone');
    // The platform OTP purposes have no "deletion" value; customer_login is the identity proof [ASM].
    return this.otp.request(phone, 'customer_login');
  }

  async verifyDeletion(id: string, v: z.infer<typeof S.DeletionVerifyIn>) {
    return this.db.tx(async () => {
      const d = await lockRow<DelRow>(this.db, 'crm.deletion_request', id, 'Deletion request');
      const t = DeletionMachine.transition(d.status, 'verify');
      if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
      if (v.method === 'otp') {
        const phone = (await this.customers.contact(d.customer_id)).phone;
        await this.otp.verify(v.otpChallengeId!, v.code!, { phone: phone ?? '', purpose: 'customer_login' });
      }
      await updateRow(this.db, 'crm.deletion_request', id, {
        status: t.value,
        verificationMethod: v.method,
        verificationOtpChallengeId: v.method === 'otp' ? v.otpChallengeId : null,
        verifiedBy: RequestContext.userId(),
        verifiedAt: new Date(),
        note: v.note ?? undefined,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'crm.deletion_request',
        subjectId: id,
        before: { status: d.status },
        after: { status: t.value, method: v.method },
      });
      return this.getDeletion(id);
    });
  }

  /** Anonymise the customer's PII (§13.4) and close the membership. Transactions are kept. */
  async executeDeletion(id: string) {
    return this.db.tx(async () => {
      const d = await lockRow<DelRow>(this.db, 'crm.deletion_request', id, 'Deletion request');
      const t = DeletionMachine.transition(d.status, 'execute');
      if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
      const m = await this.db.one<MembershipRow>(
        `SELECT * FROM crm.membership WHERE customer_id = $1 FOR UPDATE`,
        [d.customer_id],
      );
      if (m) {
        // Live points are forfeited with the membership [ASM]; the ledger records them as expired.
        const lots = await this.db.query<{ id: string; points_remaining: number }>(
          `SELECT id, points_remaining FROM crm.points_lot WHERE membership_id = $1 AND points_remaining > 0 FOR UPDATE`,
          [m.id],
        );
        for (const l of lots) {
          await this.db.query(
            `UPDATE crm.points_lot SET points_remaining = 0, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
            [l.id],
          );
          await this.loyalty.ledgerEntry(m.id, 'expire', -l.points_remaining, {
            lotId: l.id,
            source: { type: 'crm.deletion_request', id },
            note: 'forfeited on customer data deletion',
          });
        }
        await this.db.query(
          `UPDATE crm.member_offer SET status = 'expired', updated_at = now() WHERE membership_id = $1 AND status = 'issued'`,
          [m.id],
        );
        if (m.status !== 'closed') await updateRow(this.db, 'crm.membership', m.id, { status: 'closed' });
      }
      await this.customers.anonymise(d.customer_id);
      await updateRow(this.db, 'crm.deletion_request', id, {
        status: t.value,
        completedAt: new Date(),
        retainedFieldsNote: RETAINED_FIELDS_NOTE,
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'crm.deletion_request',
        subjectId: id,
        before: { status: d.status },
        after: { status: t.value },
      });
      // Other modules (OMS, POS, CS) drop or anonymise their own copies of contact details.
      await this.outbox.publish('crm.customer.anonymised', 'crm.customer', d.customer_id, {
        customerId: d.customer_id,
        deletionRequestId: id,
      });
      return this.getDeletion(id);
    });
  }

  async rejectDeletion(id: string, reason: string) {
    return this.db.tx(async () => {
      const d = await lockRow<DelRow>(this.db, 'crm.deletion_request', id, 'Deletion request');
      const t = DeletionMachine.transition(d.status, 'reject');
      if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
      await updateRow(this.db, 'crm.deletion_request', id, { status: t.value, rejectedReason: reason });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'crm.deletion_request',
        subjectId: id,
        before: { status: d.status },
        after: { status: t.value, reason },
      });
      return this.getDeletion(id);
    });
  }

  // ---------- merges ----------

  async requestMerge(v: z.infer<typeof S.MergeIn>) {
    if (v.fromCustomerId === v.intoCustomerId)
      throw AppError.badRequest('CRM_MERGE_SAME', 'Cannot merge a customer into itself');
    return this.db.tx(async () => {
      await this.customers.activeRow(v.fromCustomerId);
      await this.customers.activeRow(v.intoCustomerId);
      const row = await insertRow<{ id: string }>(this.db, 'crm.customer_merge', {
        fromCustomerId: v.fromCustomerId,
        intoCustomerId: v.intoCustomerId,
        reason: v.reason,
        requestedBy: RequestContext.userId(),
      });
      const req = await this.approvals.request({
        policyCode: 'CUSTOMER_MERGE',
        subjectType: MERGE_SUBJECT,
        subjectId: row.id,
        snapshot: { ...v },
      });
      const out = await updateRow(this.db, 'crm.customer_merge', row.id, { approvalRequestId: req.id });
      await this.audit.record({ action: 'create', subjectType: MERGE_SUBJECT, subjectId: row.id, after: v });
      return toApi(out);
    });
  }

  async onMergeDecided(o: ApprovalOutcome, approved: boolean) {
    const mg = await lockRow<{
      id: string;
      from_customer_id: string;
      into_customer_id: string;
      status: MergeStatus;
    }>(this.db, 'crm.customer_merge', o.subjectId);
    const t = MergeMachine.transition(mg.status, approved ? 'complete' : 'reject');
    if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
    if (approved) await this.merge(mg.id, mg.from_customer_id, mg.into_customer_id);
    await updateRow(this.db, 'crm.customer_merge', mg.id, {
      status: t.value,
      completedAt: approved ? new Date() : null,
    });
    await this.audit.record({
      action: approved ? 'approve' : 'reject',
      subjectType: MERGE_SUBJECT,
      subjectId: mg.id,
      before: { status: mg.status },
      after: { status: t.value },
    });
  }

  private async merge(mergeId: string, fromId: string, intoId: string) {
    const from = await this.customers.activeRow(fromId);
    await this.customers.activeRow(intoId);
    await lockRow(this.db, 'crm.customer', fromId);
    await lockRow(this.db, 'crm.customer', intoId);
    await this.db.query(
      `UPDATE crm.customer_address SET customer_id = $2, is_default = false, updated_at = now() WHERE customer_id = $1`,
      [fromId, intoId],
    );
    const mFrom = await this.db.one<MembershipRow>(
      `SELECT * FROM crm.membership WHERE customer_id = $1 FOR UPDATE`,
      [fromId],
    );
    const mInto = await this.db.one<MembershipRow>(
      `SELECT * FROM crm.membership WHERE customer_id = $1 FOR UPDATE`,
      [intoId],
    );
    if (mFrom && !mInto) {
      await updateRow(this.db, 'crm.membership', mFrom.id, { customerId: intoId });
    } else if (mFrom && mInto) {
      // Both are members: move live lots (same expiry) and any debt to the survivor, close the duplicate.
      const source = { type: MERGE_SUBJECT, id: mergeId };
      const lots = await this.db.query<{
        id: string;
        earned_at: Date;
        expires_at: Date;
        points_remaining: number;
      }>(
        `SELECT * FROM crm.points_lot WHERE membership_id = $1 AND points_remaining > 0 AND expires_at > now() FOR UPDATE`,
        [mFrom.id],
      );
      for (const l of lots) {
        await this.db.query(
          `UPDATE crm.points_lot SET points_remaining = 0, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
          [l.id],
        );
        await this.loyalty.ledgerEntry(mFrom.id, 'merge_out', -l.points_remaining, { lotId: l.id, source });
        const nl = await this.loyalty.addLotAt(
          mInto,
          l.points_remaining,
          'merge_in',
          l.earned_at,
          l.expires_at,
          source,
        );
        await this.loyalty.ledgerEntry(mInto.id, 'merge_in', l.points_remaining, {
          lotId: nl.id,
          refLotId: l.id,
          source,
        });
      }
      if (mFrom.points_debt > 0)
        await this.db.query(
          `UPDATE crm.membership SET points_debt = points_debt + $2, updated_at = now() WHERE id = $1`,
          [mInto.id, mFrom.points_debt],
        );
      await updateRow(this.db, 'crm.membership', mFrom.id, { status: 'closed', pointsDebt: 0 });
    }
    await updateRow(this.db, 'crm.customer', fromId, { status: 'merged', mergedIntoId: intoId });
    await this.audit.record({
      action: 'state_change',
      subjectType: 'crm.customer',
      subjectId: fromId,
      before: { status: from.status },
      after: { status: 'merged', mergedIntoId: intoId },
    });
  }
}
