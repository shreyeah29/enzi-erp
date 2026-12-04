import { uuidv7 } from '@enzi/domain-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CustomerService, LoyaltyService } from '../src/modules/crm/index.js';
import { MessagingService } from '../src/platform/msg/messaging.service.js';
import { OutboxService } from '../src/platform/outbox/outbox.service.js';
import { Harness, type Fixture } from './support/harness.js';
import { enrolInStore, enrolOnline, idem, otpCode, phone, verifiedRedeemOtp } from './support/crm.js';

const h = new Harness();
let fx: Fixture;
type U = Awaited<ReturnType<Harness['user']>>;
let staff: U, delStaff: U, crmA: U, crmB: U, privacy: U;
let loyalty: LoyaltyService;

const doc = (type = 'pos.sale') => ({ type, id: uuidv7() });

async function rule(u: U, n: number, maxRedeemPctOfBill = '50') {
  await h
    .http()
    .post('/api/v1/admin/crm/programme-rules')
    .set(u.auth)
    .send({
      earnPointsPerInr: '0.01',
      redeemInrPerPoint: '1',
      maxRedeemPctOfBill,
      expiryMonths: 12,
      expiryReminderDays: 30,
      foundingMemberLimitN: n,
      foundingTierCode: 'FOUNDING',
      defaultTierCode: 'MEMBER',
      birthdayOfferBenefit: { type: 'percent_off', value: 10 },
    })
    .expect(201);
}

const balance = async (membershipId: string) => (await loyalty.balance(membershipId)).points;

beforeAll(async () => {
  await h.start();
  fx = await h.org();
  staff = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: fx.locations.mum }]);
  delStaff = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: fx.locations.del }]);
  crmA = await h.user([{ role: 'CRM_MANAGER' }]);
  crmB = await h.user([{ role: 'CRM_MANAGER' }]);
  privacy = await h.user([{ role: 'PRIVACY_OFFICER' }]);
  loyalty = h.app.get(LoyaltyService);
  await rule(crmA, 0); // known values for the points tests: 1 point per ₹100, ₹1 per point, no founding tier
});
afterAll(async () => {
  // Leave the programme as seeded (0016: max 20% of a bill, founding N = 1000) for other test files.
  await rule(crmA, 1000, '20');
  await h.stop();
});

describe('CRM membership (AC-41)', () => {
  it('AC-41 enrols a member in store by phone + OTP, once per phone, within the store scope', async () => {
    const ph = phone();
    const otp = await h
      .http()
      .post('/api/v1/store/members/otp')
      .set(staff.auth)
      .set(idem())
      .send({ phone: ph })
      .expect(200);
    const code = await otpCode(h, otp.body.challengeId);
    const wrong = code === '000000' ? '111111' : '000000';
    const bad = await h
      .http()
      .post('/api/v1/store/members/enrol')
      .set(staff.auth)
      .set(idem())
      .send({ phone: ph, challengeId: otp.body.challengeId, code: wrong, locationId: fx.locations.mum });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('CRM_OTP_INVALID');
    const attempts = await h.db.one<{ attempts: number }>(
      `SELECT attempts FROM iam.otp_challenge WHERE id = $1`,
      [otp.body.challengeId],
    );
    expect(attempts!.attempts).toBe(1);

    // A Delhi user cannot enrol for Mumbai.
    const other = await h
      .http()
      .post('/api/v1/store/members/enrol')
      .set(delStaff.auth)
      .set(idem())
      .send({ phone: ph, challengeId: otp.body.challengeId, code, locationId: fx.locations.mum });
    expect(other.status).toBe(403);

    const ok = await h
      .http()
      .post('/api/v1/store/members/enrol')
      .set(staff.auth)
      .set(idem())
      .send({
        phone: ph,
        challengeId: otp.body.challengeId,
        code,
        locationId: fx.locations.mum,
        firstName: 'Meera',
        consents: [{ channel: 'whatsapp', purpose: 'marketing', granted: true }],
      })
      .expect(201);
    expect(ok.body.membership.memberNo).toMatch(/^M\d{8}$/);
    expect(ok.body.membership.tierCode).toBe('MEMBER');
    expect(ok.body.membership.joinChannel).toBe('store');
    expect(ok.body.customer.phone).not.toBe(ph); // masked
    expect(ok.body.points.points).toBe(0);
    const m = await h.db.one<{ otp_challenge_id: string; join_location_id: string }>(
      `SELECT otp_challenge_id, join_location_id FROM crm.membership WHERE id = $1`,
      [ok.body.membership.id],
    );
    expect(m).toEqual({ otp_challenge_id: otp.body.challengeId, join_location_id: fx.locations.mum });
    const ev = await h.db.one(
      `SELECT 1 FROM intg.outbox_event WHERE event_type = 'crm.member.enrolled' AND aggregate_id = $1`,
      [ok.body.membership.id],
    );
    expect(ev).toBeTruthy();

    // The OTP is single use, and a phone holds one membership.
    const replay = await h
      .http()
      .post('/api/v1/store/members/enrol')
      .set(staff.auth)
      .set(idem())
      .send({ phone: ph, challengeId: otp.body.challengeId, code, locationId: fx.locations.mum });
    expect(replay.body.code).toBe('CRM_OTP_INVALID');
    const otp2 = await h
      .http()
      .post('/api/v1/store/members/otp')
      .set(staff.auth)
      .set(idem())
      .send({ phone: ph })
      .expect(200);
    const again = await h
      .http()
      .post('/api/v1/store/members/enrol')
      .set(staff.auth)
      .set(idem())
      .send({
        phone: ph,
        challengeId: otp2.body.challengeId,
        code: await otpCode(h, otp2.body.challengeId),
        locationId: fx.locations.mum,
      });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('CRM_ALREADY_MEMBER');

    const summary = await h
      .http()
      .get(`/api/v1/store/members/${encodeURIComponent(ph)}/summary`)
      .set(staff.auth)
      .expect(200);
    expect(summary.body.membership.memberNo).toBe(ok.body.membership.memberNo);
  });

  it('AC-41 enrols a member online by phone + OTP (public, rate-limited per phone)', async () => {
    const ph = phone();
    const r = await enrolOnline(h, ph);
    expect(r.membership.tierCode).toBe('MEMBER');
    const c = await h.db.one<{ created_channel: string }>(
      `SELECT c.created_channel FROM crm.customer c JOIN crm.membership m ON m.customer_id = c.id WHERE m.id = $1`,
      [r.membership.id],
    );
    expect(c!.created_channel).toBe('online');

    const ph2 = phone();
    for (let i = 0; i < 3; i++)
      await h.http().post('/api/v1/commerce/membership/otp').set(idem()).send({ phone: ph2 }).expect(200);
    const limited = await h.http().post('/api/v1/commerce/membership/otp').set(idem()).send({ phone: ph2 });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('CRM_OTP_RATE_LIMITED');
  });

  it('AC-41 gives the founding tier to the first N members only (N is configurable)', async () => {
    const cur = await h.db.one<{ n: number }>(
      `SELECT coalesce(max(founding_seq), 0)::int AS n FROM crm.membership`,
    );
    await rule(crmA, cur!.n + 2);
    try {
      const a = await enrolOnline(h, phone());
      const b = await enrolOnline(h, phone());
      const c = await enrolOnline(h, phone());
      expect([a, b, c].map((x) => [x.membership.tierCode, x.membership.isFoundingMember])).toEqual([
        ['FOUNDING', true],
        ['FOUNDING', true],
        ['MEMBER', false],
      ]);
      const seq = await h.db.query<{ founding_seq: number | null }>(
        `SELECT founding_seq FROM crm.membership WHERE id = ANY($1::uuid[]) ORDER BY joined_at`,
        [[a.membership.id, b.membership.id, c.membership.id]],
      );
      expect(seq.map((s) => s.founding_seq)).toEqual([cur!.n + 1, cur!.n + 2, null]);
    } finally {
      await rule(crmA, 0);
    }
  });

  it('AC-41 points expire 12 months after earning, with a reminder before expiry', async () => {
    const s = await enrolInStore(h, staff, fx.locations.mum, phone());
    const e = await loyalty.earn(s.customer.id, doc(), '10000.00');
    expect(e.points).toBe(100);
    const lot = await h.db.one<{ ok: boolean }>(
      `SELECT expires_at = earned_at + interval '12 months' AS ok FROM crm.points_lot WHERE id = $1`,
      [e.lotId],
    );
    expect(lot!.ok).toBe(true);

    // 10 days before expiry: one reminder (marketing, consent given on WhatsApp) and a crm.points.expiring event.
    await h.db.query(`UPDATE crm.points_lot SET expires_at = now() + interval '10 days' WHERE id = $1`, [
      e.lotId,
    ]);
    await h.runJob('crm.points_expiry_reminder');
    await h.runJob('crm.points_expiry_reminder');
    const msgs = await h.db.query<{ status: string; channel: string }>(
      `SELECT m.status, m.channel FROM msg.message m JOIN msg.template t ON t.id = m.template_id
       WHERE t.code = 'CRM_POINTS_EXPIRING' AND m.customer_id = $1`,
      [s.customer.id],
    );
    expect(msgs).toEqual([{ status: 'queued', channel: 'whatsapp' }]);
    const ev = await h.db.query(
      `SELECT 1 FROM intg.outbox_event WHERE event_type = 'crm.points.expiring' AND aggregate_id = $1`,
      [s.membership.id],
    );
    expect(ev).toHaveLength(1);

    // Past expiry: the daily job expires the lot and the balance drops.
    await h.db.query(
      `UPDATE crm.points_lot SET earned_at = now() - interval '12 months 1 minute', expires_at = now() - interval '1 minute' WHERE id = $1`,
      [e.lotId],
    );
    expect(await balance(s.membership.id)).toBe(0);
    await h.runJob('crm.points_expiry');
    const led = await h.db.query<{ entry_type: string; points: number }>(
      `SELECT entry_type, points FROM crm.points_ledger WHERE membership_id = $1 ORDER BY created_at`,
      [s.membership.id],
    );
    expect(led).toEqual([
      { entry_type: 'earn', points: 100 },
      { entry_type: 'expire', points: -100 },
    ]);
  });
});

describe('CRM points', () => {
  it('redeems FIFO across lots, nearest expiry first, skipping expired lots, with OTP and limits', async () => {
    const ph = phone();
    const s = await enrolInStore(h, staff, fx.locations.mum, ph);
    const cid = s.customer.id;
    const a = await loyalty.earn(cid, doc(), '10000'); // 100, expires in 12 months
    const b = await loyalty.earn(cid, doc(), '5000'); // 50
    const c = await loyalty.earn(cid, doc(), '3000'); // 30
    await h.db.query(`UPDATE crm.points_lot SET expires_at = now() + interval '2 months' WHERE id = $1`, [
      b.lotId,
    ]);
    await h.db.query(
      `UPDATE crm.points_lot SET earned_at = now() - interval '13 months', expires_at = now() - interval '1 day' WHERE id = $1`,
      [c.lotId],
    );
    expect(await balance(s.membership.id)).toBe(150); // the expired lot no longer counts

    // Earn is idempotent per source document.
    const sale = doc();
    await loyalty.earn(cid, sale, '100');
    expect((await loyalty.earn(cid, sale, '100')).duplicate).toBe(true);

    await expect(
      loyalty.redeem(cid, doc(), 10, { otpChallengeId: uuidv7(), billAmount: '1000' }),
    ).rejects.toMatchObject({ code: 'CRM_OTP_INVALID' });

    const otp = await verifiedRedeemOtp(h, staff, ph);
    await expect(
      loyalty.redeem(cid, doc(), 152, { otpChallengeId: otp, billAmount: '1000' }),
    ).rejects.toMatchObject({ code: 'CRM_POINTS_INSUFFICIENT' });
    await expect(
      loyalty.redeem(cid, doc(), 30, { otpChallengeId: otp, billAmount: '40' }),
    ).rejects.toMatchObject({
      code: 'CRM_REDEEM_ABOVE_BILL_LIMIT',
    });

    const r = await loyalty.redeem(cid, doc(), 120, { otpChallengeId: otp, billAmount: '1000' });
    expect(r.value).toBe('120.00');
    expect(r.lots!.map((l) => [l.lotId, l.points])).toEqual([
      [b.lotId, 50],
      [a.lotId, 70],
    ]);
    expect(await balance(s.membership.id)).toBe(31);
    // A verified OTP backs one redemption only.
    await expect(loyalty.redeem(cid, doc(), 1, { otpChallengeId: otp })).rejects.toMatchObject({
      code: 'CRM_OTP_INVALID',
    });
    const redeemRows = await h.db.query<{ otp_challenge_id: string; base_amount: string }>(
      `SELECT otp_challenge_id, base_amount FROM crm.points_ledger WHERE membership_id = $1 AND entry_type = 'redeem'`,
      [s.membership.id],
    );
    expect(redeemRows.every((x) => x.otp_challenge_id === otp)).toBe(true);
  });

  it('AC-32 a return reverses the earned points and restores the redeemed points', async () => {
    const ph = phone();
    const s = await enrolInStore(h, staff, fx.locations.mum, ph);
    const cid = s.customer.id;
    const s1 = doc();
    const e1 = await loyalty.earn(cid, s1, '10000'); // 100
    const lot1 = await h.db.one<{ expires_at: Date }>(`SELECT expires_at FROM crm.points_lot WHERE id = $1`, [
      e1.lotId,
    ]);

    // Sale 2 pays 40 with points and earns 20 on ₹2,000.
    const s2 = doc();
    await loyalty.redeem(cid, s2, 40, { otpChallengeId: await verifiedRedeemOtp(h, staff, ph) });
    await loyalty.earn(cid, s2, '2000');
    expect(await balance(s.membership.id)).toBe(80);

    // Sale 2 is returned in full.
    const ret = doc('rtn.return');
    const rev = await loyalty.reverseEarn(cid, s2, '2000', ret);
    expect(rev.points).toBe(20);
    const res = await loyalty.restoreRedeemed(cid, s2, ret);
    expect(res.points).toBe(40);
    expect(await balance(s.membership.id)).toBe(100);
    const restored = await h.db.one<{ expires_at: Date; origin: string }>(
      `SELECT l.expires_at, l.origin FROM crm.points_ledger x JOIN crm.points_lot l ON l.id = x.lot_id
       WHERE x.entry_type = 'restore_redeem' AND x.source_id = $1`,
      [ret.id],
    );
    expect(restored!.origin).toBe('restore_redeem');
    expect(restored!.expires_at.toISOString()).toBe(lot1!.expires_at.toISOString()); // original expiry kept
    // Replays of the same return change nothing.
    expect((await loyalty.reverseEarn(cid, s2, '2000', ret)).duplicate).toBe(true);
    expect((await loyalty.restoreRedeemed(cid, s2, ret)).duplicate).toBe(true);
    expect(await balance(s.membership.id)).toBe(100);

    // Spend 90, then return half of sale 1: 50 to reverse, 10 left in lots, 40 carried as debt.
    await loyalty.redeem(cid, doc(), 90, { otpChallengeId: await verifiedRedeemOtp(h, staff, ph) });
    const half = await loyalty.reverseEarn(cid, s1, '5000', doc('rtn.return'));
    expect(half).toMatchObject({ points: 50, fromLots: 10, debt: 40 });
    expect(await balance(s.membership.id)).toBe(-40);
    // The debt nets against the next earn.
    await loyalty.earn(cid, doc(), '6000'); // 60
    expect(await loyalty.balance(s.membership.id)).toEqual({ points: 20, lotPoints: 20, debt: 0 });
    // The ledger always equals the balance.
    const sum = await h.db.one<{ s: number }>(
      `SELECT sum(points)::int AS s FROM crm.points_ledger WHERE membership_id = $1`,
      [s.membership.id],
    );
    expect(sum!.s).toBe(20);
  });

  it('earns on pos.sale.completed and reverses on rtn.return.completed', async () => {
    const s = await enrolInStore(h, staff, fx.locations.mum, phone());
    const saleId = uuidv7();
    const returnId = uuidv7();
    await h.db.tx(() =>
      h.app.get(OutboxService).publish('pos.sale.completed', 'pos.sale', saleId, {
        saleId,
        customerId: s.customer.id,
        pointsEligibleAmount: '4500.00',
      }),
    );
    await h.drainEvents();
    expect(await balance(s.membership.id)).toBe(45);
    await h.db.tx(() =>
      h.app.get(OutboxService).publish('rtn.return.completed', 'rtn.return', returnId, {
        returnId,
        customerId: s.customer.id,
        originalSourceType: 'pos.sale',
        originalSourceId: saleId,
        returnedAmount: '4500.00',
      }),
    );
    await h.drainEvents();
    expect(await balance(s.membership.id)).toBe(0);
  });

  it('manual point adjustments need POINTS_ADJUSTMENT approval by another CRM manager', async () => {
    const s = await enrolOnline(h, phone());
    const req = await h
      .http()
      .post('/api/v1/admin/crm/points/adjust')
      .set(crmA.auth)
      .send({ membershipId: s.membership.id, points: 25, reasonNote: 'Goodwill after a late delivery' })
      .expect(200);
    expect(req.body.status).toBe('requested');
    expect(await balance(s.membership.id)).toBe(0);
    const self = await h
      .http()
      .post(`/api/v1/admin/approvals/${req.body.approvalRequestId}/decision`)
      .set(crmA.auth)
      .send({ decision: 'approve' });
    expect(self.status).toBe(403);
    const denied = await h
      .http()
      .post('/api/v1/admin/crm/points/adjust')
      .set(staff.auth)
      .send({ membershipId: s.membership.id, points: 5, reasonNote: 'x' });
    expect(denied.status).toBe(403);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${req.body.approvalRequestId}/decision`)
      .set(crmB.auth)
      .send({ decision: 'approve' })
      .expect(200);
    expect(await balance(s.membership.id)).toBe(25);
    const row = await h.db.one<{ entry_type: string; approval_request_id: string }>(
      `SELECT entry_type, approval_request_id FROM crm.points_ledger WHERE membership_id = $1`,
      [s.membership.id],
    );
    expect(row).toEqual({ entry_type: 'manual_adjust', approval_request_id: req.body.approvalRequestId });
  });
});

describe('CRM consent and privacy', () => {
  it('AC-42 marketing messages are not sent without consent for that channel', async () => {
    const ph = phone();
    const s = await enrolInStore(h, staff, fx.locations.mum, ph, { email: 'asha@example.com' });
    const msg = h.app.get(MessagingService);
    const send = (templateCode: string, channel: 'whatsapp' | 'email') =>
      h.db.tx(() =>
        msg.send({
          templateCode,
          channel,
          recipient: channel === 'email' ? 'asha@example.com' : ph,
          customerId: s.customer.id,
          variables: { points: 10, expiresOn: '2027-01-01' },
        }),
      );
    expect((await send('CRM_POINTS_EXPIRING', 'whatsapp')).status).toBe('queued'); // consent given on WhatsApp
    expect((await send('CRM_POINTS_EXPIRING', 'email')).status).toBe('suppressed_no_consent'); // none on e-mail
    expect((await send('CRM_MEMBER_WELCOME', 'email')).status).toBe('queued'); // transactional: no consent needed

    // The customer withdraws WhatsApp marketing consent at the till.
    const after = await h
      .http()
      .post(`/api/v1/store/customers/${s.customer.id}/consents`)
      .set(staff.auth)
      .set(idem())
      .send({
        consents: [{ channel: 'whatsapp', purpose: 'marketing', granted: false }],
        consentTextVersion: 'v1',
        locationId: fx.locations.mum,
      })
      .expect(200);
    expect(
      after.body.find((c: { channel: string; purpose: string }) => c.purpose === 'marketing').granted,
    ).toBe(false);
    expect((await send('CRM_POINTS_EXPIRING', 'whatsapp')).status).toBe('suppressed_no_consent');
    const ev = await h.db.one(
      `SELECT 1 FROM intg.outbox_event WHERE event_type = 'crm.consent.changed' AND aggregate_id = $1
         AND payload->>'granted' = 'false'`,
      [s.customer.id],
    );
    expect(ev).toBeTruthy();
    // History is append-only.
    const hist = await h
      .http()
      .get(`/api/v1/admin/crm/customers/${s.customer.id}/consents`)
      .set(crmA.auth)
      .expect(200);
    expect(hist.body.filter((c: { purpose: string }) => c.purpose === 'marketing')).toHaveLength(2);

    // The expiry reminder job goes through the same check.
    const e = await loyalty.earn(s.customer.id, doc(), '1000');
    await h.db.query(`UPDATE crm.points_lot SET expires_at = now() + interval '5 days' WHERE id = $1`, [
      e.lotId,
    ]);
    await h.runJob('crm.points_expiry_reminder');
    const r = await h.db.one<{ status: string }>(
      `SELECT m.status FROM msg.message m JOIN msg.template t ON t.id = m.template_id
       WHERE t.code = 'CRM_POINTS_EXPIRING' AND m.customer_id = $1 AND m.related_type = 'crm.membership'`,
      [s.customer.id],
    );
    expect(r!.status).toBe('suppressed_no_consent');
  });

  it('keeps customer PII encrypted at rest and masked unless the caller may see it', async () => {
    const ph = phone();
    const created = await h
      .http()
      .post('/api/v1/store/customers')
      .set(staff.auth)
      .set(idem())
      .send({
        phone: ph,
        firstName: 'Kavya',
        lastName: 'Iyer',
        email: 'kavya@example.com',
        locationId: fx.locations.mum,
      })
      .expect(201);
    expect(created.body.phone).toMatch(/^\+91 \d{2}•••••\d{3}$/);
    const dup = await h
      .http()
      .post('/api/v1/store/customers')
      .set(staff.auth)
      .set(idem())
      .send({ phone: ph, locationId: fx.locations.mum });
    expect(dup.body.code).toBe('CRM_PHONE_EXISTS');
    const raw = await h.db.one<Record<string, unknown>>(`SELECT * FROM crm.customer WHERE id = $1`, [
      created.body.id,
    ]);
    expect(JSON.stringify(raw)).not.toContain(ph.slice(3));
    expect(JSON.stringify(raw)).not.toContain('Iyer');

    const masked = await h
      .http()
      .get(`/api/v1/admin/crm/customers/${created.body.id}`)
      .set(staff.auth)
      .expect(200);
    expect(masked.body.piiMasked).toBe(true);
    expect(masked.body.email).toBe('k•••@example.com');
    const full = await h
      .http()
      .get(`/api/v1/admin/crm/customers/${created.body.id}`)
      .set(crmA.auth)
      .expect(200);
    expect(full.body).toMatchObject({
      phone: ph,
      lastName: 'Iyer',
      email: 'kavya@example.com',
      piiMasked: false,
    });
    const audited = await h.db.one(
      `SELECT 1 FROM audit.audit_log WHERE action = 'view_sensitive' AND subject_id = $1 AND actor_id = $2`,
      [created.body.id, crmA.id],
    );
    expect(audited).toBeTruthy();
    const lookup = await h
      .http()
      .get('/api/v1/store/customers')
      .query({ phone: ph })
      .set(staff.auth)
      .expect(200);
    expect(lookup.body).toHaveLength(1);
    expect(lookup.body[0].id).toBe(created.body.id);
  });

  it('AC-47 a customer deletion request anonymises PII and keeps the transactions', async () => {
    const ph = phone();
    const s = await enrolInStore(h, staff, fx.locations.mum, ph, {
      email: 'del@example.com',
      birthDate: '1990-05-17',
    });
    const cid = s.customer.id;
    await h
      .http()
      .post(`/api/v1/admin/crm/customers/${cid}/addresses`)
      .set(crmA.auth)
      .send({ line1: '12 Hill Road', city: 'Mumbai', stateCode: '27', postalCode: '400050', isDefault: true })
      .expect(201);
    await loyalty.earn(cid, doc(), '2500');

    const forbidden = await h
      .http()
      .post('/api/v1/admin/crm/deletion-requests')
      .set(staff.auth)
      .send({ customerId: cid, requestChannel: 'store' });
    expect(forbidden.status).toBe(403);

    const dr = await h
      .http()
      .post('/api/v1/admin/crm/deletion-requests')
      .set(privacy.auth)
      .send({ customerId: cid, requestChannel: 'email' })
      .expect(201);
    expect(dr.body.status).toBe('received');
    const early = await h
      .http()
      .post(`/api/v1/admin/crm/deletion-requests/${dr.body.id}/execute`)
      .set(privacy.auth);
    expect(early.status).toBe(409);

    // Identity is verified by an OTP to the customer's phone.
    const otp = await h
      .http()
      .post(`/api/v1/admin/crm/deletion-requests/${dr.body.id}/otp`)
      .set(privacy.auth)
      .expect(200);
    await h
      .http()
      .post(`/api/v1/admin/crm/deletion-requests/${dr.body.id}/verify`)
      .set(privacy.auth)
      .send({
        method: 'otp',
        otpChallengeId: otp.body.challengeId,
        code: await otpCode(h, otp.body.challengeId),
      })
      .expect(200);
    const done = await h
      .http()
      .post(`/api/v1/admin/crm/deletion-requests/${dr.body.id}/execute`)
      .set(privacy.auth)
      .expect(200);
    expect(done.body.status).toBe('completed');
    expect(done.body.retainedFieldsNote).toContain('8 years');

    const raw = await h.db.one<Record<string, unknown>>(`SELECT * FROM crm.customer WHERE id = $1`, [cid]);
    expect(raw).toMatchObject({
      status: 'anonymised',
      phone_hash: null,
      phone_enc: null,
      first_name_enc: null,
      last_name_enc: null,
      email_enc: null,
      birth_date_enc: null,
      birth_month: null,
    });
    expect(raw!.customer_no).toBe(s.customer.customerNo);
    const view = await h.http().get(`/api/v1/admin/crm/customers/${cid}`).set(privacy.auth).expect(200);
    expect(view.body).toMatchObject({
      phone: null,
      firstName: null,
      email: null,
      birthDate: null,
      addresses: [],
    });
    // Transactions stay (with the anonymised reference); the membership is closed and live points forfeited.
    const led = await h.db.query<{ entry_type: string }>(
      `SELECT entry_type FROM crm.points_ledger WHERE membership_id = $1 ORDER BY created_at`,
      [s.membership.id],
    );
    expect(led.map((l) => l.entry_type)).toEqual(['earn', 'expire']);
    const m = await h.db.one<{ status: string }>(`SELECT status FROM crm.membership WHERE id = $1`, [
      s.membership.id,
    ]);
    expect(m!.status).toBe('closed');
    expect(
      await h.db.one(
        `SELECT 1 FROM intg.outbox_event WHERE event_type = 'crm.customer.anonymised' AND aggregate_id = $1`,
        [cid],
      ),
    ).toBeTruthy();
    // The phone is no longer linked: it can register as a new customer.
    expect(await h.app.get(CustomerService).findByPhone(ph)).toBeUndefined();
    const fresh = await h
      .http()
      .post('/api/v1/store/customers')
      .set(staff.auth)
      .set(idem())
      .send({ phone: ph, locationId: fx.locations.mum })
      .expect(201);
    expect(fresh.body.id).not.toBe(cid);
  });

  it('merges duplicate customers only after CUSTOMER_MERGE approval, moving live points', async () => {
    const a = await enrolOnline(h, phone());
    const b = await enrolOnline(h, phone());
    const ca = (await h.db.one<{ customer_id: string }>(
      `SELECT customer_id FROM crm.membership WHERE id = $1`,
      [a.membership.id],
    ))!.customer_id;
    const cb = (await h.db.one<{ customer_id: string }>(
      `SELECT customer_id FROM crm.membership WHERE id = $1`,
      [b.membership.id],
    ))!.customer_id;
    await loyalty.earn(ca, doc(), '3000'); // 30
    await loyalty.earn(cb, doc(), '1000'); // 10
    const req = await h
      .http()
      .post('/api/v1/admin/crm/customers/merge')
      .set(crmA.auth)
      .send({ fromCustomerId: ca, intoCustomerId: cb, reason: 'Same person, two numbers' })
      .expect(200);
    expect(await balance(b.membership.id)).toBe(10);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${req.body.approvalRequestId}/decision`)
      .set(crmB.auth)
      .send({ decision: 'approve' })
      .expect(200);
    expect(await balance(b.membership.id)).toBe(40);
    expect(await balance(a.membership.id)).toBe(0);
    const from = await h.db.one<{ status: string; merged_into_id: string }>(
      `SELECT status, merged_into_id FROM crm.customer WHERE id = $1`,
      [ca],
    );
    expect(from).toEqual({ status: 'merged', merged_into_id: cb });
    // Earn on the old customer id follows the merge.
    await loyalty.earn(ca, doc(), '500');
    expect(await balance(b.membership.id)).toBe(45);
  });

  it('issues the birthday offer once in the birthday month to consenting members', async () => {
    const month = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(5, 7);
    const s = await enrolInStore(h, staff, fx.locations.mum, phone(), { birthDate: `1992-${month}-01` });
    const noConsent = await enrolOnline(h, phone(), { birthDate: `1993-${month}-02` });
    await h.runJob('crm.birthday_offers');
    await h.runJob('crm.birthday_offers');
    const offers = await h.db.query<{ membership_id: string; status: string }>(
      `SELECT membership_id, status FROM crm.member_offer WHERE offer_type = 'birthday' AND membership_id = ANY($1::uuid[])`,
      [[s.membership.id, noConsent.membership.id]],
    );
    expect(offers).toEqual([{ membership_id: s.membership.id, status: 'issued' }]);
    const summary = await loyalty.summary(s.customer.id);
    expect(summary.offers).toHaveLength(1);
  });
});
