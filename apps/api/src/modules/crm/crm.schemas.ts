import { z } from 'zod';

/** E.164, or a 10-digit Indian mobile number (normalised to +91 by the service) [ASM primary market India]. */
export const Phone = z
  .string()
  .trim()
  .regex(/^(\+[1-9]\d{6,14}|[6-9]\d{9})$/, 'phone must be E.164 (+919812345678) or a 10-digit Indian mobile');

export const ConsentChannel = z.enum(['whatsapp', 'email', 'sms']);
export const ConsentPurpose = z.enum(['transactional', 'marketing']);

export const ConsentIn = z.object({
  channel: ConsentChannel,
  purpose: ConsentPurpose,
  granted: z.boolean(),
});
export type ConsentIn = z.infer<typeof ConsentIn>;

export const AddressIn = z.object({
  type: z.enum(['shipping', 'billing']).default('shipping'),
  line1: z.string().min(1).max(200),
  line2: z.string().max(200).optional(),
  line3: z.string().max(200).optional(),
  city: z.string().min(1).max(100),
  stateCode: z.string().length(2).optional(),
  postalCode: z.string().min(3).max(12),
  countryCode: z.string().length(2).default('IN'),
  isDefault: z.boolean().default(false),
});
export type AddressIn = z.infer<typeof AddressIn>;

const PersonFields = {
  firstName: z.string().trim().min(1).max(80).optional(),
  lastName: z.string().trim().max(80).optional(),
  email: z.email().max(200).optional(),
  birthDate: z.iso.date().optional(),
  preferredChannel: z.enum(['whatsapp', 'email']).optional(),
};

export const CustomerIn = z.object({
  phone: Phone,
  ...PersonFields,
  locationId: z.uuid().optional(),
  consents: z.array(ConsentIn).default([]),
  consentTextVersion: z.string().min(1).max(40).default('v1'),
});
export type CustomerIn = z.infer<typeof CustomerIn>;

export const CustomerPatch = z.object({
  firstName: z.string().trim().min(1).max(80).nullish(),
  lastName: z.string().trim().max(80).nullish(),
  email: z.email().max(200).nullish(),
  birthDate: z.iso.date().nullish(),
  preferredChannel: z.enum(['whatsapp', 'email']).optional(),
});
export type CustomerPatch = z.infer<typeof CustomerPatch>;

export const ConsentsIn = z.object({
  consents: z.array(ConsentIn).min(1),
  consentTextVersion: z.string().min(1).max(40),
  source: z.enum(['pos', 'web', 'import', 'back_office']).default('back_office'),
  locationId: z.uuid().optional(),
});

export const CustomerListQuery = z.object({
  phone: Phone.optional(),
  customerNo: z.string().max(20).optional(),
  status: z.enum(['active', 'merged', 'anonymised']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const MergeIn = z.object({
  fromCustomerId: z.uuid(),
  intoCustomerId: z.uuid(),
  reason: z.string().min(1).max(500),
});

// ---------- OTP and enrolment ----------

export const OtpRequestIn = z.object({ phone: Phone });
export const OtpVerifyIn = z.object({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) });

export const EnrolIn = z.object({
  phone: Phone,
  challengeId: z.uuid(),
  code: z.string().regex(/^\d{6}$/),
  ...PersonFields,
  locationId: z.uuid().optional(),
  consents: z.array(ConsentIn).default([]),
  consentTextVersion: z.string().min(1).max(40).default('v1'),
});
export type EnrolIn = z.infer<typeof EnrolIn>;

// ---------- programme ----------

export const TierIn = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{1,29}$/),
  name: z.string().min(1).max(80),
  rank: z.number().int().min(1).max(1000),
  earnMultiplier: z
    .string()
    .regex(/^\d+(\.\d{1,4})?$/)
    .default('1'),
  rulesJson: z.record(z.string(), z.unknown()).default({}),
});
export const TierPatch = z.object({
  name: z.string().min(1).max(80).optional(),
  earnMultiplier: z
    .string()
    .regex(/^\d+(\.\d{1,4})?$/)
    .optional(),
  rulesJson: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(['active', 'inactive']).optional(),
});

const Num = z.string().regex(/^\d+(\.\d+)?$/);
export const ProgrammeRuleIn = z.object({
  earnPointsPerInr: Num,
  redeemInrPerPoint: Num,
  maxRedeemPctOfBill: Num,
  expiryMonths: z.number().int().min(1).max(120).default(12),
  expiryReminderDays: z.number().int().min(0).max(365).default(30),
  foundingMemberLimitN: z.number().int().min(0),
  foundingTierCode: z.string().optional(),
  defaultTierCode: z.string(),
  birthdayOfferBenefit: z.record(z.string(), z.unknown()).default({}),
  birthdayOfferValidDays: z.number().int().min(1).max(366).default(30),
  validFrom: z.iso.datetime({ offset: true }).optional(),
  note: z.string().max(500).optional(),
});
export type ProgrammeRuleIn = z.infer<typeof ProgrammeRuleIn>;

export const MembershipListQuery = z.object({
  tierCode: z.string().optional(),
  status: z.enum(['active', 'suspended', 'closed']).optional(),
  founding: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const MembershipPatch = z
  .object({
    tierCode: z.string().optional(),
    status: z.enum(['active', 'suspended', 'closed']).optional(),
    note: z.string().min(1).max(500),
  })
  .refine((v) => v.tierCode || v.status, 'tierCode or status is required');

export const AdjustIn = z.object({
  membershipId: z.uuid(),
  points: z
    .number()
    .int()
    .refine((n) => n !== 0, 'points must not be zero'),
  reasonNote: z.string().min(1).max(500),
});

export const OfferIn = z.object({
  membershipId: z.uuid(),
  offerType: z.enum(['early_access', 'founding']),
  validFrom: z.iso.date(),
  validTo: z.iso.date(),
  benefitJson: z.record(z.string(), z.unknown()).default({}),
});
export const OfferListQuery = z.object({
  membershipId: z.uuid().optional(),
  offerType: z.enum(['birthday', 'founding', 'early_access']).optional(),
  status: z.enum(['issued', 'redeemed', 'expired']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ---------- privacy ----------

export const DeletionIn = z.object({
  customerId: z.uuid(),
  requestChannel: z.enum(['store', 'online', 'email', 'phone', 'back_office']),
  note: z.string().max(500).optional(),
});
export const DeletionVerifyIn = z
  .object({
    method: z.enum(['otp', 'document', 'in_person']),
    otpChallengeId: z.uuid().optional(),
    code: z
      .string()
      .regex(/^\d{6}$/)
      .optional(),
    note: z.string().max(500).optional(),
  })
  .refine(
    (v) => v.method !== 'otp' || (v.otpChallengeId && v.code),
    'otpChallengeId and code are required for OTP verification',
  );
export const RejectIn = z.object({ reason: z.string().min(1).max(500) });
export const DeletionListQuery = z.object({
  status: z.enum(['received', 'verified', 'completed', 'rejected']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
