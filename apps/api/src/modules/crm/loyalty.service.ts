import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { dec, StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { type ApprovalOutcome, ApprovalService } from '../../platform/wf/approval.service.js';
import type * as S from './crm.schemas.js';
import { CustomerService } from './customer.service.js';
import { OtpService } from './otp.service.js';

export interface SourceDoc {
  type: string;
  id: string;
}

export interface RuleRow {
  id: string;
  version: number;
  earn_points_per_inr: string;
  redeem_inr_per_point: string;
  max_redeem_pct_of_bill: string;
  expiry_months: number;
  expiry_reminder_days: number;
  founding_member_limit_n: number;
  founding_tier_id: string | null;
  default_tier_id: string;
  birthday_offer_benefit: Record<string, unknown>;
  birthday_offer_valid_days: number;
  valid_from: Date;
}

export interface MembershipRow {
  id: string;
  customer_id: string;
  member_no: string;
  tier_id: string;
  joined_at: Date;
  join_channel: 'store' | 'online';
  is_founding_member: boolean;
  founding_seq: number | null;
  points_debt: number;
  status: MembershipStatus;
  row_version: number;
}

interface LotRow {
  id: string;
  membership_id: string;
  expires_at: Date;
  points_earned: number;
  points_remaining: number;
}

interface LedgerExtra {
  lotId?: string | null;
  source?: SourceDoc | null;
  ref?: SourceDoc | null;
  refLotId?: string | null;
  baseAmount?: string | null;
  otpChallengeId?: string | null;
  approvalRequestId?: string | null;
  note?: string | null;
}

type MembershipStatus = 'active' | 'suspended' | 'closed';
export const MembershipMachine = new StateMachine<MembershipStatus, 'suspend' | 'reactivate' | 'close'>(
  'Membership',
  {
    suspend: { from: ['active'], to: 'suspended' },
    reactivate: { from: ['suspended'], to: 'active' },
    close: { from: ['active', 'suspended'], to: 'closed' },
  },
);

type AdjStatus = 'requested' | 'approved' | 'rejected';
export const AdjustmentMachine = new StateMachine<AdjStatus, 'approve' | 'reject'>('Points adjustment', {
  approve: { from: ['requested'], to: 'approved' },
  reject: { from: ['requested'], to: 'rejected' },
});

type OfferStatus = 'issued' | 'redeemed' | 'expired';
export const OfferMachine = new StateMachine<OfferStatus, 'redeem' | 'expire'>('Member offer', {
  redeem: { from: ['issued'], to: 'redeemed' },
  expire: { from: ['issued'], to: 'expired' },
});

export const ADJUSTMENT_SUBJECT = 'crm.points_adjustment';

const istToday = (now = new Date()) => new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const offerCode = (prefix: string) => `${prefix}-${randomBytes(5).toString('hex').toUpperCase()}`;

/**
 * Membership and points (spec §4.14, §6.11 W10). Enrolment is free, by phone + OTP, in store or online; the first N
 * members (programme rule) get the founding tier [OWN DQ 13.8]. Points are lots that expire `expiry_months` (12) after
 * earning [OWN DQ 13.5]; redemption needs an OTP and consumes the lots nearest expiry first (FIFO). Returns reverse the
 * earn and restore the redeemed share into new lots that keep the original expiry. Manual adjustments go through the
 * POINTS_ADJUSTMENT approval (CRM Manager, maker-checker).
 */
@Injectable()
export class LoyaltyService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(OtpService) private readonly otp: OtpService,
  ) {}

  // ---------- programme rules and tiers ----------

  async currentRule(): Promise<RuleRow> {
    const r = await this.db.one<RuleRow>(
      `SELECT * FROM crm.programme_rule WHERE valid_from <= now() ORDER BY valid_from DESC, version DESC LIMIT 1`,
    );
    if (!r) throw AppError.rule('CRM_NO_PROGRAMME_RULE', 'No loyalty programme rule is in force');
    return r;
  }

  async listRules() {
    return toApiAll(await this.db.query(`SELECT * FROM crm.programme_rule ORDER BY version DESC`));
  }

  /** Programme rules are versioned: a change is a new version from `validFrom` (default now). */
  async createRule(v: S.ProgrammeRuleIn) {
    return this.db.tx(async () => {
      const defaultTier = await this.tierByCode(v.defaultTierCode);
      const foundingTier = v.foundingTierCode ? await this.tierByCode(v.foundingTierCode) : null;
      if (v.foundingMemberLimitN > 0 && !foundingTier)
        throw AppError.rule('CRM_FOUNDING_TIER_REQUIRED', 'A founding tier is required when N > 0');
      await this.db.query(`SELECT pg_advisory_xact_lock(hashtext('crm.programme_rule'))`);
      const n = await this.db.one<{ v: number }>(
        `SELECT coalesce(max(version), 0)::int + 1 AS v FROM crm.programme_rule`,
      );
      const row = await insertRow<{ id: string }>(this.db, 'crm.programme_rule', {
        version: n!.v,
        earnPointsPerInr: v.earnPointsPerInr,
        redeemInrPerPoint: v.redeemInrPerPoint,
        maxRedeemPctOfBill: v.maxRedeemPctOfBill,
        expiryMonths: v.expiryMonths,
        expiryReminderDays: v.expiryReminderDays,
        foundingMemberLimitN: v.foundingMemberLimitN,
        foundingTierId: foundingTier?.id ?? null,
        defaultTierId: defaultTier.id,
        birthdayOfferBenefit: v.birthdayOfferBenefit,
        birthdayOfferValidDays: v.birthdayOfferValidDays,
        validFrom: v.validFrom ?? new Date(),
        note: v.note ?? null,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'crm.programme_rule',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  async listTiers() {
    return toApiAll(await this.db.query(`SELECT * FROM crm.tier ORDER BY rank`));
  }

  async tierByCode(code: string) {
    const t = await this.db.one<{ id: string; code: string; status: string }>(
      `SELECT * FROM crm.tier WHERE code = $1`,
      [code],
    );
    if (!t) throw AppError.notFound('Tier', code);
    return t;
  }

  private async tier(id: string) {
    return (await this.db.one<{ id: string; code: string; name: string; earn_multiplier: string }>(
      `SELECT * FROM crm.tier WHERE id = $1`,
      [id],
    ))!;
  }

  async createTier(v: z.infer<typeof S.TierIn>) {
    return this.db.tx(async () => {
      if (await this.db.one(`SELECT 1 FROM crm.tier WHERE code = $1 OR rank = $2`, [v.code, v.rank]))
        throw AppError.conflict('CRM_TIER_EXISTS', 'A tier with this code or rank already exists');
      const row = await insertRow<{ id: string }>(this.db, 'crm.tier', v);
      await this.audit.record({ action: 'create', subjectType: 'crm.tier', subjectId: row.id, after: row });
      return toApi(row);
    });
  }

  async updateTier(id: string, v: z.infer<typeof S.TierPatch>, expectedVersion?: number) {
    return this.db.tx(async () => {
      const before = await lockRow(this.db, 'crm.tier', id, 'Tier');
      const row = await updateRow(this.db, 'crm.tier', id, v, expectedVersion);
      await this.audit.record({
        action: 'update',
        subjectType: 'crm.tier',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  // ---------- enrolment ----------

  /**
   * Enrol a member by phone + OTP (W10). Store enrolment needs the store's scope; online enrolment is public and
   * proven by the OTP alone. Creates the customer when needed and records the consents captured with the enrolment.
   */
  async enrol(v: S.EnrolIn, channel: 'store' | 'online') {
    if (channel === 'store') {
      if (!v.locationId)
        throw AppError.badRequest('CRM_LOCATION_REQUIRED', 'locationId is required in store');
      const loc = await this.org.location(v.locationId);
      await this.access.assert('crm.member.enrol', { legalEntityId: loc.legalEntityId, locationId: loc.id });
    }
    return this.db.tx(async () => {
      const otp = await this.otp.verify(v.challengeId, v.code, { phone: v.phone, purpose: 'member_enrol' });
      const { customer } = await this.customers.findOrCreateByPhone(
        { ...v, locationId: channel === 'store' ? v.locationId : undefined },
        channel,
        channel === 'store' ? 'pos' : 'web',
      );
      if (await this.db.one(`SELECT 1 FROM crm.membership WHERE customer_id = $1`, [customer.id]))
        throw AppError.conflict('CRM_ALREADY_MEMBER', 'This customer is already a member');
      const rule = await this.currentRule();
      // Founding offer: the first N members get the founding tier [OWN DQ 13.8; N per OD-14 is configuration].
      await this.db.query(`SELECT pg_advisory_xact_lock(hashtext('crm.founding_seq'))`);
      const f = await this.db.one<{ n: number }>(
        `SELECT coalesce(max(founding_seq), 0)::int AS n FROM crm.membership`,
      );
      const founding = !!rule.founding_tier_id && f!.n < rule.founding_member_limit_n;
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('crm.member_seq')::text AS n`);
      const m = await insertRow<MembershipRow>(this.db, 'crm.membership', {
        customerId: customer.id,
        memberNo: `M${seq!.n.padStart(8, '0')}`,
        tierId: founding ? rule.founding_tier_id : rule.default_tier_id,
        joinChannel: channel,
        joinLocationId: channel === 'store' ? v.locationId : null,
        isFoundingMember: founding,
        foundingSeq: founding ? f!.n + 1 : null,
        otpChallengeId: otp.challengeId,
      });
      const tier = await this.tier(m.tier_id);
      await this.audit.record({
        action: 'create',
        subjectType: 'crm.membership',
        subjectId: m.id,
        after: { memberNo: m.member_no, tier: tier.code, joinChannel: channel, founding },
      });
      await this.outbox.publish('crm.member.enrolled', 'crm.membership', m.id, {
        membershipId: m.id,
        customerId: customer.id,
        memberNo: m.member_no,
        tierCode: tier.code,
        joinChannel: channel,
        isFoundingMember: founding,
      });
      const c = await this.customers.contact(customer.id);
      const useEmail = c.preferredChannel === 'email' && c.email;
      await this.messaging.send({
        templateCode: 'CRM_MEMBER_WELCOME',
        channel: useEmail ? 'email' : 'whatsapp',
        recipient: (useEmail ? c.email : c.phone)!,
        customerId: customer.id,
        variables: { memberNo: m.member_no, tier: tier.name },
        relatedType: 'crm.membership',
        relatedId: m.id,
        fallbackEmail: useEmail ? null : (c.email ?? null), // §9.2 I4 (transactional only)
      });
      return this.summary(customer.id);
    });
  }

  // ---------- membership views ----------

  /** The membership of a customer (following merges), or undefined. */
  async membershipOf(customerId: string): Promise<MembershipRow | undefined> {
    const id = await this.resolveCustomer(customerId);
    return this.db.one<MembershipRow>(`SELECT * FROM crm.membership WHERE customer_id = $1`, [id]);
  }

  /** Is this customer an identified, active member? (PIM member prices, OMS early access, §4.14.) */
  async isMember(customerId: string): Promise<boolean> {
    return (await this.membershipOf(customerId))?.status === 'active';
  }

  async balance(membershipId: string): Promise<{ points: number; lotPoints: number; debt: number }> {
    const r = await this.db.one<{ lots: number; debt: number }>(
      `SELECT coalesce((SELECT sum(points_remaining) FROM crm.points_lot
                        WHERE membership_id = m.id AND points_remaining > 0 AND expires_at > now()), 0)::int AS lots,
              m.points_debt AS debt
       FROM crm.membership m WHERE m.id = $1`,
      [membershipId],
    );
    if (!r) throw AppError.notFound('Membership', membershipId);
    return { points: r.lots - r.debt, lotPoints: r.lots, debt: r.debt };
  }

  /** Member summary for POS / storefront / Back Office: masked customer, tier, balance, points expiring soon. */
  async summary(customerId: string) {
    const id = await this.resolveCustomer(customerId);
    const c = await this.customers.row(id);
    const m = await this.db.one<MembershipRow>(`SELECT * FROM crm.membership WHERE customer_id = $1`, [id]);
    if (!m) return { customer: this.customers.view(c, false), membership: null, points: null, offers: [] };
    const rule = await this.currentRule();
    const tier = await this.tier(m.tier_id);
    const expiring = await this.db.query<{ expires_at: Date; points: number }>(
      `SELECT expires_at, sum(points_remaining)::int AS points FROM crm.points_lot
       WHERE membership_id = $1 AND points_remaining > 0 AND expires_at > now()
         AND expires_at <= now() + make_interval(days => $2)
       GROUP BY expires_at ORDER BY expires_at`,
      [m.id, rule.expiry_reminder_days],
    );
    const offers = await this.db.query(
      `SELECT code, offer_type, valid_from, valid_to, benefit_json FROM crm.member_offer
       WHERE membership_id = $1 AND status = 'issued' AND valid_to >= current_date ORDER BY valid_to`,
      [m.id],
    );
    return {
      customer: this.customers.view(c, false),
      membership: {
        id: m.id,
        memberNo: m.member_no,
        tierCode: tier.code,
        tierName: tier.name,
        isFoundingMember: m.is_founding_member,
        foundingSeq: m.founding_seq,
        joinChannel: m.join_channel,
        joinedAt: m.joined_at.toISOString(),
        status: m.status,
      },
      points: {
        ...(await this.balance(m.id)),
        redeemValuePerPoint: rule.redeem_inr_per_point,
        expiringSoon: expiring.map((e) => ({ expiresAt: e.expires_at.toISOString(), points: e.points })),
      },
      offers: toApiAll(offers),
    };
  }

  async summaryByPhone(phone: string) {
    const c = await this.customers.findByPhone(phone);
    if (!c) throw AppError.notFound('Customer');
    return this.summary(c.id);
  }

  async listMemberships(q: z.infer<typeof S.MembershipListQuery>) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.tierCode) {
      params.push(q.tierCode);
      where.push(`t.code = $${params.length}`);
    }
    if (q.status) {
      params.push(q.status);
      where.push(`m.status = $${params.length}`);
    }
    if (q.founding !== undefined) {
      params.push(q.founding);
      where.push(`m.is_founding_member = $${params.length}`);
    }
    params.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT m.*, t.code AS tier_code, c.customer_no FROM crm.membership m
         JOIN crm.tier t ON t.id = m.tier_id JOIN crm.customer c ON c.id = m.customer_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY m.joined_at DESC LIMIT $${params.length}`,
        params,
      ),
    );
  }

  async getMembership(id: string) {
    const m = await getRow<MembershipRow>(this.db, 'crm.membership', id, 'Membership');
    const lots = await this.db.query(
      `SELECT * FROM crm.points_lot WHERE membership_id = $1 ORDER BY expires_at, earned_at`,
      [id],
    );
    return {
      ...toApi(m),
      tierCode: (await this.tier(m.tier_id)).code,
      balance: await this.balance(id),
      lots: toApiAll(lots),
      allowedActions: MembershipMachine.allowedActions(m.status),
    };
  }

  async ledger(membershipId: string) {
    return toApiAll(
      await this.db.query(
        `SELECT * FROM crm.points_ledger WHERE membership_id = $1 ORDER BY created_at, id`,
        [membershipId],
      ),
    );
  }

  /** CRM Manager: change tier and / or status (suspend, reactivate, close). */
  async patchMembership(id: string, v: z.infer<typeof S.MembershipPatch>, expectedVersion?: number) {
    return this.db.tx(async () => {
      const m = await lockRow<MembershipRow>(this.db, 'crm.membership', id, 'Membership');
      const patch: Record<string, unknown> = {};
      if (v.tierCode) patch.tierId = (await this.tierByCode(v.tierCode)).id;
      if (v.status && v.status !== m.status) {
        const action = v.status === 'active' ? 'reactivate' : v.status === 'suspended' ? 'suspend' : 'close';
        const t = MembershipMachine.transition(m.status, action);
        if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
        patch.status = t.value;
      }
      const row = await updateRow<MembershipRow>(this.db, 'crm.membership', id, patch, expectedVersion);
      await this.audit.record({
        action: patch.status ? 'state_change' : 'update',
        subjectType: 'crm.membership',
        subjectId: id,
        before: { tierId: m.tier_id, status: m.status },
        after: { tierId: row.tier_id, status: row.status, note: v.note },
      });
      return this.getMembership(id);
    });
  }

  // ---------- points: public API for POS, OMS and RTN ----------

  /**
   * Earn on a net paid value (§6.11): points = floor(amount × earn rate × tier multiplier), one lot expiring
   * `expiry_months` later. Idempotent per source document. Non-members and inactive members earn nothing.
   */
  async earn(customerId: string, source: SourceDoc, amount: string) {
    return this.db.tx(async () => {
      const m = await this.lockMembership(customerId);
      if (!m || m.status !== 'active')
        return { points: 0, reason: m ? 'membership_inactive' : 'not_a_member' };
      const dup = await this.db.one<{ points: number; lot_id: string }>(
        `SELECT points, lot_id FROM crm.points_ledger WHERE membership_id = $1 AND entry_type = 'earn'
           AND source_type = $2 AND source_id = $3`,
        [m.id, source.type, source.id],
      );
      if (dup) return { points: dup.points, lotId: dup.lot_id, duplicate: true };
      const rule = await this.currentRule();
      const tier = await this.tier(m.tier_id);
      const points = dec(amount).mul(rule.earn_points_per_inr).mul(tier.earn_multiplier).floor(0).toNumber();
      if (points <= 0) return { points: 0, reason: 'below_minimum' };
      const lot = await this.addLot(m, points, 'earn', rule.expiry_months, source);
      await this.ledgerEntry(m.id, 'earn', points, { lotId: lot.id, source, baseAmount: amount });
      return { points, lotId: lot.id, expiresAt: lot.expires_at.toISOString() };
    });
  }

  /**
   * Redeem points as a tender (§6.11, §10.6). Needs a points_redeem OTP verified for the member's phone; within the
   * balance and the per-bill maximum; consumes the lots nearest expiry first. Idempotent per source document.
   */
  async redeem(
    customerId: string,
    source: SourceDoc,
    points: number,
    o: { otpChallengeId: string; billAmount?: string },
  ) {
    if (!Number.isInteger(points) || points <= 0)
      throw AppError.badRequest('CRM_POINTS_INVALID', 'points must be a positive integer');
    return this.db.tx(async () => {
      const m = await this.lockMembership(customerId);
      if (!m) throw AppError.rule('CRM_NOT_A_MEMBER', 'The customer is not a member');
      if (m.status !== 'active')
        throw AppError.rule('CRM_MEMBERSHIP_INACTIVE', `The membership is ${m.status}`);
      const prior = await this.db.one<{ points: number; value: string }>(
        `SELECT (-sum(points))::int AS points, sum(base_amount)::text AS value FROM crm.points_ledger
         WHERE membership_id = $1 AND entry_type = 'redeem' AND source_type = $2 AND source_id = $3
         HAVING count(*) > 0`,
        [m.id, source.type, source.id],
      );
      if (prior) return { points: prior.points, value: prior.value, duplicate: true };
      const phone = (await this.customers.contact(m.customer_id)).phone;
      if (!phone) throw AppError.rule('CRM_CUSTOMER_INACTIVE', 'The customer has no phone');
      await this.otp.assertVerified(o.otpChallengeId, phone, 'points_redeem');
      if (
        await this.db.one(`SELECT 1 FROM crm.points_ledger WHERE otp_challenge_id = $1`, [o.otpChallengeId])
      )
        throw AppError.rule('CRM_OTP_INVALID', 'This verification code was already used for a redemption');
      const rule = await this.currentRule();
      const value = dec(points).mul(rule.redeem_inr_per_point);
      if (o.billAmount !== undefined) {
        const max = dec(o.billAmount).mul(rule.max_redeem_pct_of_bill).div(100);
        if (value.gt(max))
          throw AppError.rule('CRM_REDEEM_ABOVE_BILL_LIMIT', 'Points cover at most part of a bill', {
            maxValue: max.toFixed(2),
            maxPct: rule.max_redeem_pct_of_bill,
          });
      }
      const bal = await this.balance(m.id);
      if (points > bal.points)
        throw AppError.rule('CRM_POINTS_INSUFFICIENT', 'Not enough points', { available: bal.points });
      const used = await this.consume(m, points, 'redeem', {
        source,
        otpChallengeId: o.otpChallengeId,
        valuePerPoint: rule.redeem_inr_per_point,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'crm.points_redeem',
        subjectId: m.id,
        after: { source, points, value: value.toFixed(2) },
      });
      return { points, value: value.toFixed(2), lots: used };
    });
  }

  /**
   * Return: reverse the points earned on the returned value (§6.11, AC-32). Taken from the original lot first, then
   * from other live lots (nearest expiry first); what the member already spent becomes a debt netted against future
   * earn [ASM §6.11]. Idempotent per (return document, original document).
   */
  async reverseEarn(customerId: string, original: SourceDoc, returnedAmount: string, returnDoc: SourceDoc) {
    return this.db.tx(async () => {
      const m = await this.lockMembership(customerId);
      if (!m) return { points: 0, reason: 'not_a_member' };
      const dup = await this.db.one<{ points: number }>(
        `SELECT (-sum(points))::int AS points FROM crm.points_ledger WHERE membership_id = $1 AND entry_type = 'reverse_earn'
           AND source_type = $2 AND source_id = $3 AND ref_source_type = $4 AND ref_source_id = $5 HAVING count(*) > 0`,
        [m.id, returnDoc.type, returnDoc.id, original.type, original.id],
      );
      if (dup) return { points: dup.points, duplicate: true };
      const earn = await this.db.one<{ points: number; lot_id: string; base_amount: string }>(
        `SELECT points, lot_id, base_amount FROM crm.points_ledger WHERE membership_id = $1 AND entry_type = 'earn'
           AND source_type = $2 AND source_id = $3`,
        [m.id, original.type, original.id],
      );
      if (!earn) return { points: 0, reason: 'nothing_earned' };
      const done = await this.db.one<{ n: number }>(
        `SELECT coalesce(-sum(points), 0)::int AS n FROM crm.points_ledger WHERE membership_id = $1
           AND entry_type = 'reverse_earn' AND ref_source_type = $2 AND ref_source_id = $3`,
        [m.id, original.type, original.id],
      );
      const share = dec(earn.points).mul(returnedAmount).div(earn.base_amount).round(0).toNumber();
      const points = Math.min(earn.points - done!.n, share);
      if (points <= 0) return { points: 0, reason: 'already_reversed' };
      const extra = { source: returnDoc, ref: original, baseAmount: returnedAmount };
      const used = await this.consume(m, points, 'reverse_earn', extra, earn.lot_id, true);
      const fromLots = used.reduce((a, u) => a + u.points, 0);
      const debt = points - fromLots;
      if (debt > 0) {
        await this.db.query(
          `UPDATE crm.membership SET points_debt = points_debt + $2, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
          [m.id, debt],
        );
        await this.ledgerEntry(m.id, 'reverse_earn', -debt, {
          ...extra,
          note: 'already spent: carried as debt',
        });
      }
      return { points, fromLots, debt };
    });
  }

  /**
   * Return: put back the redeemed share (§6.11, AC-32) as new lots that keep the original lots' expiry. Points whose
   * original expiry has passed are not restored (§4.14 c). `points` limits the restore (default: all of it).
   * Idempotent per (return document, original document).
   */
  async restoreRedeemed(customerId: string, original: SourceDoc, returnDoc: SourceDoc, points?: number) {
    return this.db.tx(async () => {
      const m = await this.lockMembership(customerId);
      if (!m) return { points: 0, reason: 'not_a_member' };
      const dup = await this.db.one<{ points: number }>(
        `SELECT sum(points)::int AS points FROM crm.points_ledger WHERE membership_id = $1 AND entry_type = 'restore_redeem'
           AND source_type = $2 AND source_id = $3 AND ref_source_type = $4 AND ref_source_id = $5 HAVING count(*) > 0`,
        [m.id, returnDoc.type, returnDoc.id, original.type, original.id],
      );
      if (dup) return { points: dup.points, duplicate: true };
      const lots = await this.db.query<{
        lot_id: string;
        expires_at: Date;
        redeemed: number;
        restored: number;
      }>(
        `SELECT r.lot_id, l.expires_at, (-sum(r.points))::int AS redeemed,
                coalesce((SELECT sum(x.points) FROM crm.points_ledger x WHERE x.entry_type = 'restore_redeem'
                  AND x.ref_lot_id = r.lot_id AND x.ref_source_type = $2 AND x.ref_source_id = $3), 0)::int AS restored
         FROM crm.points_ledger r JOIN crm.points_lot l ON l.id = r.lot_id
         WHERE r.membership_id = $1 AND r.entry_type = 'redeem' AND r.source_type = $2 AND r.source_id = $3
         GROUP BY r.lot_id, l.expires_at ORDER BY l.expires_at DESC`,
        [m.id, original.type, original.id],
      );
      let want = points ?? Number.MAX_SAFE_INTEGER;
      let restored = 0;
      let expired = 0;
      const now = Date.now();
      for (const l of lots) {
        const open = l.redeemed - l.restored;
        if (open <= 0 || want <= 0) continue;
        const take = Math.min(open, want);
        if (l.expires_at.getTime() <= now) {
          expired += take; // outside the validity period: not restorable
          continue;
        }
        const lot = await this.addLotAt(m, take, 'restore_redeem', new Date(), l.expires_at, returnDoc);
        await this.ledgerEntry(m.id, 'restore_redeem', take, {
          lotId: lot.id,
          source: returnDoc,
          ref: original,
          refLotId: l.lot_id,
        });
        restored += take;
        want -= take;
      }
      return { points: restored, notRestoredExpired: expired };
    });
  }

  // ---------- manual adjustments (POINTS_ADJUSTMENT approval) ----------

  async requestAdjustment(v: z.infer<typeof S.AdjustIn>) {
    return this.db.tx(async () => {
      const m = await lockRow<MembershipRow>(this.db, 'crm.membership', v.membershipId, 'Membership');
      if (v.points < 0 && -v.points > (await this.balance(m.id)).points)
        throw AppError.rule('CRM_POINTS_INSUFFICIENT', 'Not enough points to deduct');
      const a = await insertRow<{ id: string }>(this.db, 'crm.points_adjustment', {
        membershipId: m.id,
        points: v.points,
        reasonNote: v.reasonNote,
        requestedBy: RequestContext.userId(),
      });
      const req = await this.approvals.request({
        policyCode: 'POINTS_ADJUSTMENT',
        subjectType: ADJUSTMENT_SUBJECT,
        subjectId: a.id,
        snapshot: { memberNo: m.member_no, points: v.points, reasonNote: v.reasonNote },
      });
      const row = await updateRow(this.db, 'crm.points_adjustment', a.id, { approvalRequestId: req.id });
      await this.audit.record({
        action: 'create',
        subjectType: ADJUSTMENT_SUBJECT,
        subjectId: a.id,
        after: { membershipId: m.id, points: v.points },
      });
      return toApi(row);
    });
  }

  async listAdjustments(status?: string) {
    return toApiAll(
      await this.db.query(
        `SELECT * FROM crm.points_adjustment WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT 500`,
        [status ?? null],
      ),
    );
  }

  /** Approval handler (runs inside the decision transaction). */
  async onAdjustmentDecided(o: ApprovalOutcome, approved: boolean) {
    const a = await lockRow<{ id: string; membership_id: string; points: number; status: AdjStatus }>(
      this.db,
      'crm.points_adjustment',
      o.subjectId,
    );
    const t = AdjustmentMachine.transition(a.status, approved ? 'approve' : 'reject');
    if (!t.ok) throw AppError.conflict(t.code, t.message, t.details);
    if (approved) {
      const m = await lockRow<MembershipRow>(this.db, 'crm.membership', a.membership_id, 'Membership');
      const source = { type: ADJUSTMENT_SUBJECT, id: a.id };
      if (a.points > 0) {
        const rule = await this.currentRule();
        const lot = await this.addLot(m, a.points, 'manual_adjust', rule.expiry_months, source);
        await this.ledgerEntry(m.id, 'manual_adjust', a.points, {
          lotId: lot.id,
          source,
          approvalRequestId: o.requestId,
        });
      } else {
        if (-a.points > (await this.balance(m.id)).points)
          throw AppError.rule('CRM_POINTS_INSUFFICIENT', 'Not enough points to deduct');
        await this.consume(m, -a.points, 'manual_adjust', { source, approvalRequestId: o.requestId });
      }
    }
    await updateRow(this.db, 'crm.points_adjustment', a.id, {
      status: t.value,
      decidedBy: o.decidedBy,
      decidedAt: new Date(),
    });
    await this.audit.record({
      action: approved ? 'approve' : 'reject',
      subjectType: ADJUSTMENT_SUBJECT,
      subjectId: a.id,
      before: { status: a.status },
      after: { status: t.value },
    });
  }

  // ---------- member offers ----------

  async listOffers(q: z.infer<typeof S.OfferListQuery>) {
    return toApiAll(
      await this.db.query(
        `SELECT * FROM crm.member_offer WHERE ($1::uuid IS NULL OR membership_id = $1)
           AND ($2::text IS NULL OR offer_type = $2) AND ($3::text IS NULL OR status = $3)
         ORDER BY created_at DESC LIMIT $4`,
        [q.membershipId ?? null, q.offerType ?? null, q.status ?? null, q.limit],
      ),
    );
  }

  /** CRM Manager: issue an early-access entitlement or a founding offer to a member. */
  async issueOffer(v: z.infer<typeof S.OfferIn>) {
    if (v.validTo < v.validFrom) throw AppError.badRequest('CRM_OFFER_DATES', 'validTo is before validFrom');
    return this.db.tx(async () => {
      const m = await lockRow<MembershipRow>(this.db, 'crm.membership', v.membershipId, 'Membership');
      if (m.status !== 'active')
        throw AppError.rule('CRM_MEMBERSHIP_INACTIVE', `The membership is ${m.status}`);
      const row = await insertRow<{ id: string }>(this.db, 'crm.member_offer', {
        membershipId: m.id,
        offerType: v.offerType,
        code: offerCode(v.offerType === 'early_access' ? 'EA' : 'FD'),
        validFrom: v.validFrom,
        validTo: v.validTo,
        benefitJson: v.benefitJson,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'crm.member_offer',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  /** Public API for POS / OMS: redeem a single-use member offer for this customer on a source document. */
  async redeemOffer(code: string, customerId: string, source: SourceDoc) {
    return this.db.tx(async () => {
      const o = await this.db.one<{
        id: string;
        membership_id: string;
        status: OfferStatus;
        valid_from: string;
        valid_to: string;
        redeemed_source_id: string | null;
      }>(
        `SELECT id, membership_id, status, valid_from::text, valid_to::text, redeemed_source_id
         FROM crm.member_offer WHERE code = $1 FOR UPDATE`,
        [code],
      );
      if (!o) throw AppError.notFound('Member offer', code);
      const m = await this.membershipOf(customerId);
      if (m?.id !== o.membership_id)
        throw AppError.rule('CRM_OFFER_NOT_FOR_CUSTOMER', 'The offer belongs to another member');
      if (o.status === 'redeemed' && o.redeemed_source_id === source.id) return { code, status: o.status };
      const today = istToday();
      if (today < o.valid_from || today > o.valid_to)
        throw AppError.rule('CRM_OFFER_NOT_VALID', 'The offer is not valid today');
      const t = OfferMachine.transition(o.status, 'redeem');
      if (!t.ok) throw AppError.rule('CRM_OFFER_USED', 'The offer was already used or has expired');
      await updateRow(this.db, 'crm.member_offer', o.id, {
        status: t.value,
        redeemedSourceType: source.type,
        redeemedSourceId: source.id,
        redeemedAt: new Date(),
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'crm.member_offer',
        subjectId: o.id,
        before: { status: o.status },
        after: { status: t.value, source },
      });
      return { code, status: t.value };
    });
  }

  // ---------- jobs ----------

  /** Daily: expire lots past `expires_at` (§6.11). */
  async expireLots(): Promise<number> {
    return this.db.tx(async () => {
      const lots = await this.db.query<LotRow>(
        `SELECT * FROM crm.points_lot WHERE points_remaining > 0 AND expires_at <= now()
         ORDER BY expires_at LIMIT 5000 FOR UPDATE SKIP LOCKED`,
      );
      for (const l of lots) {
        await this.db.query(
          `UPDATE crm.points_lot SET points_remaining = 0, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
          [l.id],
        );
        await this.ledgerEntry(l.membership_id, 'expire', -l.points_remaining, { lotId: l.id });
      }
      return lots.length;
    });
  }

  /**
   * Daily: remind members whose points expire within `expiry_reminder_days` (default 30), once per lot, on the
   * preferred channel. The reminder is a marketing message: the messaging service suppresses it without consent.
   */
  async remindExpiring(): Promise<{ reminded: number; suppressed: number }> {
    const rule = await this.currentRule();
    return this.db.tx(async () => {
      const due = await this.db.query<{
        membership_id: string;
        customer_id: string;
        points: number;
        first: Date;
      }>(
        `SELECT l.membership_id, m.customer_id, sum(l.points_remaining)::int AS points, min(l.expires_at) AS first
         FROM crm.points_lot l JOIN crm.membership m ON m.id = l.membership_id
         JOIN crm.customer c ON c.id = m.customer_id AND c.status = 'active'
         WHERE l.points_remaining > 0 AND l.reminder_sent_at IS NULL AND l.expires_at > now()
           AND l.expires_at <= now() + make_interval(days => $1) AND m.status = 'active'
         GROUP BY l.membership_id, m.customer_id LIMIT 2000`,
        [rule.expiry_reminder_days],
      );
      let reminded = 0;
      let suppressed = 0;
      for (const d of due) {
        const c = await this.customers.contact(d.customer_id);
        const useEmail = c.preferredChannel === 'email' && c.email;
        const expiresOn = istToday(d.first);
        const sent = await this.messaging.send({
          templateCode: 'CRM_POINTS_EXPIRING',
          channel: useEmail ? 'email' : 'whatsapp',
          recipient: (useEmail ? c.email : c.phone)!,
          customerId: d.customer_id,
          variables: { points: d.points, expiresOn },
          relatedType: 'crm.membership',
          relatedId: d.membership_id,
          fallbackEmail: useEmail ? null : (c.email ?? null), // §9.2 I4 (transactional only)
        });
        if (sent.status === 'suppressed_no_consent') suppressed++;
        else reminded++;
        await this.outbox.publish('crm.points.expiring', 'crm.membership', d.membership_id, {
          membershipId: d.membership_id,
          customerId: d.customer_id,
          points: d.points,
          firstExpiresAt: d.first.toISOString(),
        });
        await this.db.query(
          `UPDATE crm.points_lot SET reminder_sent_at = now(), updated_at = now() WHERE membership_id = $1
             AND points_remaining > 0 AND reminder_sent_at IS NULL AND expires_at > now()
             AND expires_at <= now() + make_interval(days => $2)`,
          [d.membership_id, rule.expiry_reminder_days],
        );
      }
      return { reminded, suppressed };
    });
  }

  /**
   * Daily (acts once per member per year): issue the birthday offer in the birthday month to active members who gave
   * marketing consent on their preferred channel (§6.11). Single use, valid `birthday_offer_valid_days`.
   */
  async issueBirthdayOffers(now = new Date()): Promise<number> {
    const rule = await this.currentRule();
    const today = istToday(now);
    const [year, month] = [today.slice(0, 4), Number(today.slice(5, 7))];
    return this.db.tx(async () => {
      const due = await this.db.query<{
        id: string;
        customer_id: string;
        preferred_channel: 'whatsapp' | 'email';
      }>(
        `SELECT m.id, m.customer_id, c.preferred_channel FROM crm.membership m
         JOIN crm.customer c ON c.id = m.customer_id AND c.status = 'active'
         WHERE m.status = 'active' AND c.birth_month = $1
           AND NOT EXISTS (SELECT 1 FROM crm.member_offer o WHERE o.membership_id = m.id
                           AND o.offer_type = 'birthday' AND o.period_key = $2)
         LIMIT 5000`,
        [month, year],
      );
      let issued = 0;
      for (const d of due) {
        const contact = await this.customers.contact(d.customer_id);
        const channel = d.preferred_channel === 'email' && contact.email ? 'email' : 'whatsapp';
        if (!(await this.customers.hasMarketingConsent(d.customer_id, channel))) continue;
        const validTo = new Date(
          Date.parse(`${today}T00:00:00Z`) + (rule.birthday_offer_valid_days - 1) * 86400_000,
        )
          .toISOString()
          .slice(0, 10);
        const o = await insertRow<{ id: string; code: string }>(this.db, 'crm.member_offer', {
          membershipId: d.id,
          offerType: 'birthday',
          code: offerCode('BD'),
          periodKey: year,
          validFrom: today,
          validTo,
          benefitJson: rule.birthday_offer_benefit,
        });
        await this.messaging.send({
          templateCode: 'CRM_BIRTHDAY_OFFER',
          channel,
          recipient: (channel === 'email' ? contact.email : contact.phone)!,
          customerId: d.customer_id,
          variables: { code: o.code, validTo },
          relatedType: 'crm.member_offer',
          relatedId: o.id,
          fallbackEmail: channel === 'email' ? null : (contact.email ?? null), // §9.2 I4 (transactional only)
        });
        issued++;
      }
      return issued;
    });
  }

  /** Daily: offers past their validity become expired. */
  async expireOffers(): Promise<number> {
    const r = await this.db.query(
      `UPDATE crm.member_offer SET status = 'expired', updated_at = now(), row_version = row_version + 1
       WHERE status = 'issued' AND valid_to < (now() AT TIME ZONE 'Asia/Kolkata')::date RETURNING id`,
    );
    return r.length;
  }

  // ---------- reports (§4.14 e) ----------

  async reportMembersByTier() {
    return toApiAll(
      await this.db.query(
        `SELECT t.code AS tier_code, m.join_channel, m.status, count(*)::int AS members,
                count(*) FILTER (WHERE m.is_founding_member)::int AS founding_members
         FROM crm.membership m JOIN crm.tier t ON t.id = m.tier_id
         GROUP BY t.code, t.rank, m.join_channel, m.status ORDER BY t.rank, m.join_channel, m.status`,
      ),
    );
  }

  async reportPointsLiability() {
    const rule = await this.currentRule();
    const r = await this.db.one<{ points: number; debt: number; members: number }>(
      `SELECT coalesce((SELECT sum(points_remaining) FROM crm.points_lot WHERE points_remaining > 0 AND expires_at > now()), 0)::int AS points,
              coalesce((SELECT sum(points_debt) FROM crm.membership), 0)::int AS debt,
              (SELECT count(*) FROM crm.membership WHERE status = 'active')::int AS members`,
    );
    return {
      outstandingPoints: r!.points,
      pointsDebt: r!.debt,
      activeMembers: r!.members,
      redeemInrPerPoint: rule.redeem_inr_per_point,
      liabilityInr: dec(r!.points).mul(rule.redeem_inr_per_point).toFixed(2),
    };
  }

  async reportExpiringPoints(days: number) {
    return toApiAll(
      await this.db.query(
        `SELECT (expires_at AT TIME ZONE 'Asia/Kolkata')::date AS expires_on, count(DISTINCT membership_id)::int AS members,
                sum(points_remaining)::int AS points
         FROM crm.points_lot WHERE points_remaining > 0 AND expires_at > now() AND expires_at <= now() + make_interval(days => $1)
         GROUP BY 1 ORDER BY 1`,
        [days],
      ),
    );
  }

  async reportOfferRedemption() {
    return toApiAll(
      await this.db.query(
        `SELECT offer_type, status, count(*)::int AS offers FROM crm.member_offer GROUP BY offer_type, status ORDER BY offer_type, status`,
      ),
    );
  }

  // ---------- internals ----------

  /** Follow merges to the surviving customer. */
  async resolveCustomer(customerId: string): Promise<string> {
    let id = customerId;
    for (let i = 0; i < 5; i++) {
      const r = await this.db.one<{ status: string; merged_into_id: string | null }>(
        `SELECT status, merged_into_id FROM crm.customer WHERE id = $1`,
        [id],
      );
      if (!r) throw AppError.notFound('Customer', id);
      if (r.status !== 'merged' || !r.merged_into_id) return id;
      id = r.merged_into_id;
    }
    return id;
  }

  private async lockMembership(customerId: string): Promise<MembershipRow | undefined> {
    const id = await this.resolveCustomer(customerId);
    return this.db.one<MembershipRow>(`SELECT * FROM crm.membership WHERE customer_id = $1 FOR UPDATE`, [id]);
  }

  private async addLot(
    m: MembershipRow,
    points: number,
    origin: string,
    months: number,
    source: SourceDoc,
  ): Promise<LotRow & { expires_at: Date }> {
    const t = await this.db.one<{ now: Date; exp: Date }>(
      `SELECT now() AS now, now() + make_interval(months => $1) AS exp`,
      [months],
    );
    return this.addLotAt(m, points, origin, t!.now, t!.exp, source);
  }

  /** New lot; a points debt (from a return of already-spent points) is netted first (§6.11 [ASM]). */
  async addLotAt(
    m: MembershipRow,
    points: number,
    origin: string,
    earnedAt: Date,
    expiresAt: Date,
    source: SourceDoc | null,
  ): Promise<LotRow> {
    const cur = await this.db.one<{ points_debt: number }>(
      `SELECT points_debt FROM crm.membership WHERE id = $1`,
      [m.id],
    );
    const offset = Math.min(cur!.points_debt, points);
    if (offset > 0)
      await this.db.query(
        `UPDATE crm.membership SET points_debt = points_debt - $2, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
        [m.id, offset],
      );
    return insertRow<LotRow>(this.db, 'crm.points_lot', {
      membershipId: m.id,
      origin,
      earnedAt,
      expiresAt,
      pointsEarned: points,
      pointsRemaining: points - offset,
      sourceType: source?.type ?? null,
      sourceId: source?.id ?? null,
    });
  }

  /**
   * Take points from live lots: `preferLotId` first, then nearest expiry first (FIFO). Writes one ledger row per lot.
   * With `partial`, returns what it could take; otherwise a shortfall is an error.
   */
  async consume(
    m: MembershipRow,
    points: number,
    entryType: 'redeem' | 'reverse_earn' | 'manual_adjust' | 'merge_out',
    extra: LedgerExtra & { valuePerPoint?: string },
    preferLotId?: string,
    partial = false,
  ): Promise<{ lotId: string; points: number; expiresAt: string }[]> {
    const lots = await this.db.query<LotRow>(
      `SELECT * FROM crm.points_lot WHERE membership_id = $1 AND points_remaining > 0 AND expires_at > now()
       ORDER BY (id = $2::uuid) DESC, expires_at, earned_at, id FOR UPDATE`,
      [m.id, preferLotId ?? null],
    );
    const used: { lotId: string; points: number; expiresAt: string }[] = [];
    let left = points;
    for (const l of lots) {
      if (left <= 0) break;
      const take = Math.min(left, l.points_remaining);
      await this.db.query(
        `UPDATE crm.points_lot SET points_remaining = points_remaining - $2, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
        [l.id, take],
      );
      const { valuePerPoint, ...rest } = extra;
      await this.ledgerEntry(m.id, entryType, -take, {
        ...rest,
        lotId: l.id,
        baseAmount: valuePerPoint ? dec(take).mul(valuePerPoint).toFixed(4) : (rest.baseAmount ?? null),
      });
      used.push({ lotId: l.id, points: take, expiresAt: l.expires_at.toISOString() });
      left -= take;
    }
    if (left > 0 && !partial)
      throw AppError.rule('CRM_POINTS_INSUFFICIENT', 'Not enough points', { short: left });
    return used;
  }

  async ledgerEntry(membershipId: string, entryType: string, points: number, e: LedgerExtra) {
    return insertRow(this.db, 'crm.points_ledger', {
      membershipId,
      entryType,
      points,
      lotId: e.lotId ?? null,
      sourceType: e.source?.type ?? null,
      sourceId: e.source?.id ?? null,
      refSourceType: e.ref?.type ?? null,
      refSourceId: e.ref?.id ?? null,
      refLotId: e.refLotId ?? null,
      baseAmount: e.baseAmount ?? null,
      otpChallengeId: e.otpChallengeId ?? null,
      approvalRequestId: e.approvalRequestId ?? null,
      note: e.note ?? null,
    });
  }
}
