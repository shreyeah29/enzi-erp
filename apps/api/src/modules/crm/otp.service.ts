import { randomInt } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { Db } from '../../platform/db/db.js';
import { AppError } from '../../platform/errors/app-error.js';
import { safeEqual, sha256 } from '../../platform/iam/crypto.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { normalizePhone } from './pii.js';

export type OtpPurpose = 'customer_login' | 'member_enrol' | 'points_redeem' | 'guest_checkout';

interface ChallengeRow {
  id: string;
  phone: string;
  purpose: OtpPurpose;
  code_hash: string;
  expires_at: Date;
  attempts: number;
  consumed_at: Date | null;
}

const VALID_MS = 5 * 60_000; // §13.2: OTP valid 5 minutes
const MAX_ATTEMPTS = 5; // §13.2: 5 attempts
const PER_MINUTE = 3; // §7.5: OTP 3/min, 10/h per phone
const PER_HOUR = 10;
/** A verified OTP may back one points redemption within this window [ASM]. */
export const VERIFIED_OTP_WINDOW_MIN = 15;

export const OTP_INVALID = () =>
  AppError.rule('CRM_OTP_INVALID', 'The verification code is wrong, expired or already used');

/**
 * Customer phone OTP (spec §4.14, §7.5, §13.2) on the platform `iam.otp_challenge` table. The code is sent by SMS
 * through the messaging service (template CRM_OTP) and stored only as a salted hash. A challenge is "verified" when
 * `consumed_at` is set; enrolment and redemption then reference the challenge id as proof.
 */
@Injectable()
export class OtpService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(MessagingService) private readonly messaging: MessagingService,
  ) {}

  async request(phoneIn: string, purpose: OtpPurpose): Promise<{ challengeId: string; expiresAt: string }> {
    const phone = normalizePhone(phoneIn);
    const rate = await this.db.one<{ m: number; h: number }>(
      `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 minute')::int AS m,
              count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS h
       FROM iam.otp_challenge WHERE phone = $1`,
      [phone],
    );
    if ((rate?.m ?? 0) >= PER_MINUTE || (rate?.h ?? 0) >= PER_HOUR)
      throw new AppError(429, 'CRM_OTP_RATE_LIMITED', 'Too many codes requested for this phone. Try later.');
    return this.db.tx(async () => {
      const id = uuidv7();
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const expiresAt = new Date(Date.now() + VALID_MS);
      await this.db.query(
        `INSERT INTO iam.otp_challenge (id, phone, purpose, code_hash, expires_at) VALUES ($1,$2,$3,$4,$5)`,
        [id, phone, purpose, sha256(`${id}:${code}`), expiresAt],
      );
      await this.messaging.send({
        templateCode: 'CRM_OTP',
        channel: 'sms',
        recipient: phone,
        variables: { code },
        relatedType: 'iam.otp_challenge',
        relatedId: id,
      });
      return { challengeId: id, expiresAt: expiresAt.toISOString() };
    });
  }

  /**
   * Check a code and mark the challenge verified. A wrong code counts an attempt even though the caller's transaction
   * rolls back (the counter is written outside it). Throws 422 CRM_OTP_INVALID.
   */
  async verify(
    challengeId: string,
    code: string,
    expect: { phone?: string; purpose?: OtpPurpose } = {},
  ): Promise<{ challengeId: string; phone: string; purpose: OtpPurpose }> {
    const c = await this.db.one<ChallengeRow>(`SELECT * FROM iam.otp_challenge WHERE id = $1`, [challengeId]);
    if (
      !c ||
      c.consumed_at ||
      c.expires_at.getTime() < Date.now() ||
      c.attempts >= MAX_ATTEMPTS ||
      (expect.purpose && c.purpose !== expect.purpose) ||
      (expect.phone && c.phone !== normalizePhone(expect.phone))
    )
      throw OTP_INVALID();
    if (!safeEqual(sha256(`${c.id}:${code}`), c.code_hash)) {
      await this.db.detached(() =>
        this.db.query(
          `UPDATE iam.otp_challenge SET attempts = LEAST(attempts + 1, ${MAX_ATTEMPTS}) WHERE id = $1`,
          [c.id],
        ),
      );
      throw OTP_INVALID();
    }
    const done = await this.db.one(
      `UPDATE iam.otp_challenge SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id`,
      [c.id],
    );
    if (!done) throw OTP_INVALID();
    return { challengeId: c.id, phone: c.phone, purpose: c.purpose };
  }

  /** A challenge verified recently for this phone and purpose (redemption references it by id, §8.3). */
  async assertVerified(challengeId: string, phone: string, purpose: OtpPurpose): Promise<void> {
    const c = await this.db.one(
      `SELECT 1 FROM iam.otp_challenge WHERE id = $1 AND phone = $2 AND purpose = $3 AND consumed_at IS NOT NULL
         AND consumed_at > now() - make_interval(mins => $4)`,
      [challengeId, phone, purpose, VERIFIED_OTP_WINDOW_MIN],
    );
    if (!c) throw OTP_INVALID();
  }
}
