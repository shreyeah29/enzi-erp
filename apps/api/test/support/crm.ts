import { randomInt, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { Harness } from './harness.js';

type U = { auth: Record<string, string> };

/** A unique Indian mobile number in E.164. */
export const phone = () => `+919${String(randomInt(0, 1_000_000_000)).padStart(9, '0')}`;

export const idem = () => ({ 'Idempotency-Key': randomUUID() });

/** The OTP code, read from the queued SMS (the log provider never leaves the machine). */
export async function otpCode(h: Harness, challengeId: string): Promise<string> {
  const m = await h.db.one<{ rendered_body: string }>(
    `SELECT rendered_body FROM msg.message WHERE related_type = 'iam.otp_challenge' AND related_id = $1`,
    [challengeId],
  );
  const code = /(\d{6})/.exec(m?.rendered_body ?? '')?.[1];
  if (!code) throw new Error(`no OTP message for ${challengeId}`);
  return code;
}

export const marketingWhatsapp = [
  { channel: 'whatsapp', purpose: 'marketing', granted: true },
  { channel: 'whatsapp', purpose: 'transactional', granted: true },
];

/** Store enrolment through the POS endpoints; returns the summary body. */
export async function enrolInStore(
  h: Harness,
  staff: U,
  locationId: string,
  ph: string,
  extra: Record<string, unknown> = {},
) {
  const otp = await h
    .http()
    .post('/api/v1/store/members/otp')
    .set(staff.auth)
    .set(idem())
    .send({ phone: ph })
    .expect(200);
  const code = await otpCode(h, otp.body.challengeId);
  const res = await h
    .http()
    .post('/api/v1/store/members/enrol')
    .set(staff.auth)
    .set(idem())
    .send({
      phone: ph,
      challengeId: otp.body.challengeId,
      code,
      locationId,
      firstName: 'Asha',
      lastName: 'Rao',
      consents: marketingWhatsapp,
      consentTextVersion: 'v1',
      ...extra,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as {
    customer: { id: string; customerNo: string; phone: string };
    membership: { id: string; memberNo: string; tierCode: string; isFoundingMember: boolean };
    points: { points: number };
  };
}

/** Online enrolment through the public storefront endpoints. */
export async function enrolOnline(h: Harness, ph: string, extra: Record<string, unknown> = {}) {
  const otp = await h
    .http()
    .post('/api/v1/commerce/membership/otp')
    .set(idem())
    .send({ phone: ph })
    .expect(200);
  const code = await otpCode(h, otp.body.challengeId);
  const res = await h
    .http()
    .post('/api/v1/commerce/membership/enrol')
    .set(idem())
    .send({ phone: ph, challengeId: otp.body.challengeId, code, firstName: 'Ravi', ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as {
    membership: { id: string; memberNo: string; tierCode: string; isFoundingMember: boolean };
  };
}

/** A points_redeem OTP requested and verified at the POS; returns the verified challenge id. */
export async function verifiedRedeemOtp(h: Harness, staff: U, ph: string): Promise<string> {
  const otp = await h
    .http()
    .post('/api/v1/store/members/points/redeem-otp')
    .set(staff.auth)
    .set(idem())
    .send({ phone: ph })
    .expect(200);
  const code = await otpCode(h, otp.body.challengeId);
  await h
    .http()
    .post('/api/v1/store/members/otp/verify')
    .set(staff.auth)
    .set(idem())
    .send({ challengeId: otp.body.challengeId, code })
    .expect(200);
  return otp.body.challengeId as string;
}
