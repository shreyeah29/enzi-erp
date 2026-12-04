/**
 * CRM public API (spec §4.14). Other modules use only these exports.
 *
 * POS / OMS / RTN:
 * - `CustomerService.findOrCreateByPhone(input, channel, source)`: the customer for a phone (E.164), created if new.
 * - `OtpService.request(phone, purpose)` / `OtpService.verify(challengeId, code, {phone, purpose})`.
 * - `LoyaltyService.enrol`, `summary(customerId)`, `isMember(customerId)` (member prices, early access).
 * - `LoyaltyService.earn(customerId, {type, id}, amount)`: idempotent per source document.
 * - `LoyaltyService.redeem(customerId, {type, id}, points, {otpChallengeId, billAmount})`: OTP-verified, FIFO lots.
 * - `LoyaltyService.reverseEarn(customerId, originalDoc, returnedAmount, returnDoc)` and
 *   `LoyaltyService.restoreRedeemed(customerId, originalDoc, returnDoc, points?)` for returns (AC-32).
 * - `LoyaltyService.redeemOffer(code, customerId, sourceDoc)`.
 *
 * Events consumed (payload fields read): `pos.sale.completed` {customerId, saleId, pointsEligibleAmount | netPaidAmount},
 * `om.fulfilment.delivered` {customerId, fulfilmentId, pointsEligibleAmount | netPaidAmount},
 * `rtn.return.completed` {customerId, returnId, originalSourceType, originalSourceId, returnedAmount, restorePoints?}.
 * Events published: `crm.member.enrolled`, `crm.points.expiring`, `crm.consent.changed`, `crm.customer.anonymised`.
 */
export { CrmModule } from './crm.module.js';
export { CustomerService } from './customer.service.js';
export { LoyaltyService, type SourceDoc } from './loyalty.service.js';
export { OtpService, type OtpPurpose } from './otp.service.js';
export { PrivacyService } from './privacy.service.js';
