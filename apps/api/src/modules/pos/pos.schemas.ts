import { z } from 'zod';

// Every POS input is strict: unknown fields are refused. No schema has a price, discount or override field (AC-27).

const money = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,4})?$/, 'amount must be a non-negative decimal string')
  .or(
    z
      .number()
      .nonnegative()
      .transform((n) => n.toFixed(2)),
  );
const positiveMoney = money.refine((v) => Number(v) > 0, 'amount must be positive');
const phone = z
  .string()
  .trim()
  .regex(/^(\+[1-9]\d{6,14}|[6-9]\d{9})$/, 'phone must be E.164 (+919812345678) or a 10-digit Indian mobile');

export const TENDERS = ['cash', 'card', 'upi', 'store_credit', 'points'] as const;
export type TenderType = (typeof TENDERS)[number];
export const COUNTED_TENDERS = ['cash', 'card', 'upi'] as const;

// ---------- registers ----------
export const RegisterIn = z
  .object({
    locationId: z.uuid(),
    code: z.string().trim().min(1).max(10),
    name: z.string().trim().max(60).optional(),
    deviceId: z.uuid(),
    cardTerminalRef: z.string().trim().max(60).optional(),
  })
  .strict();
export const RegisterPatch = z
  .object({
    name: z.string().trim().max(60).nullish(),
    deviceId: z.uuid().optional(),
    cardTerminalRef: z.string().trim().max(60).nullish(),
    status: z.enum(['active', 'inactive']).optional(),
  })
  .strict();
export const RegisterQuery = z.object({ locationId: z.uuid().optional() });

// ---------- sessions ----------
export const OpenSessionIn = z.object({ openingFloat: money }).strict();

export const CountsIn = z
  .object({
    counts: z
      .array(
        z
          .object({
            tenderType: z.enum(COUNTED_TENDERS),
            countedAmount: money,
            denominations: z.record(z.string().regex(/^\d+(\.\d+)?$/), z.number().int().min(0)).optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export const CloseIn = z
  .object({
    reasons: z
      .array(
        z
          .object({
            tenderType: z.enum(COUNTED_TENDERS),
            reasonCode: z.string().min(1).max(20),
            note: z.string().trim().max(500).optional(),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

export const ReconcileIn = z
  .object({
    note: z.string().trim().min(1).max(1000),
    bankDepositRef: z.string().trim().max(60).optional(),
  })
  .strict();

export const SessionListQuery = z.object({
  status: z.enum(['open', 'closing', 'closed', 'reconciled']).optional(),
  locationId: z.uuid().optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ---------- sales ----------
export const CartIn = z.object({ sessionId: z.uuid() }).strict();

export const LineIn = z
  .object({
    skuId: z.uuid().optional(),
    barcode: z.string().trim().min(1).max(50).optional(),
    qty: z.number().int().min(1).max(999).default(1),
  })
  .strict()
  .refine((v) => !!v.skuId !== !!v.barcode, 'give exactly one of skuId or barcode');

export const CustomerIn = z
  .object({
    customerId: z.uuid().optional(),
    phone: phone.optional(),
    firstName: z.string().trim().min(1).max(80).optional(),
    lastName: z.string().trim().max(80).optional(),
    email: z.email().max(200).optional(),
    consents: z
      .array(
        z
          .object({
            channel: z.enum(['whatsapp', 'email', 'sms']),
            purpose: z.enum(['transactional', 'marketing']),
            granted: z.boolean(),
          })
          .strict(),
      )
      .default([]),
    consentTextVersion: z.string().min(1).max(40).default('v1'),
  })
  .strict()
  .refine((v) => !!v.customerId !== !!v.phone, 'give exactly one of customerId or phone');

export const PaymentIn = z
  .discriminatedUnion('tenderType', [
    z.object({ tenderType: z.literal('cash'), tendered: positiveMoney }).strict(),
    z
      .object({
        tenderType: z.enum(['card', 'upi']),
        amount: positiveMoney,
        status: z.enum(['pending', 'approved', 'declined']).default('pending'),
        terminalTxnRef: z.string().trim().min(1).max(80).optional(),
        cardLast4: z
          .string()
          .regex(/^\d{4}$/)
          .optional(),
        cardScheme: z.string().trim().max(20).optional(),
      })
      .strict(),
    z.object({ tenderType: z.literal('store_credit'), amount: positiveMoney }).strict(),
    z
      .object({
        tenderType: z.literal('points'),
        points: z.number().int().positive(),
        otpChallengeId: z.uuid(),
      })
      .strict(),
  ])
  .refine(
    (v) =>
      !(v.tenderType === 'card' || v.tenderType === 'upi') || v.status !== 'approved' || !!v.terminalTxnRef,
    'an approved card / UPI payment needs the terminal reference',
  );
export type PaymentIn = z.infer<typeof PaymentIn>;

export const PaymentResultIn = z
  .object({
    status: z.enum(['approved', 'declined']),
    terminalTxnRef: z.string().trim().min(1).max(80).optional(),
    cardLast4: z
      .string()
      .regex(/^\d{4}$/)
      .optional(),
    cardScheme: z.string().trim().max(20).optional(),
  })
  .strict()
  .refine((v) => v.status !== 'approved' || !!v.terminalTxnRef, 'approved needs the terminal reference');

export const PaymentVoidIn = z
  .object({
    terminalVoidRef: z.string().trim().max(80).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const CompleteIn = z
  .object({
    /** The till's clock when the cashier pressed Complete (ISO 8601); used to refuse queued / offline sales. */
    clientTimestamp: z.iso.datetime({ offset: true }),
    receiptChannel: z.enum(['print', 'whatsapp', 'email']).default('print'),
  })
  .strict();

export const VoidIn = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

/** Hold (park) a cart to serve the next customer; recalled later in the same session. */
export const HoldIn = z.object({ note: z.string().trim().max(80).optional() }).strict();

/**
 * The Store Manager decides a pending void on the till itself (§10.4 Admin "Approve void"): they pick themselves on
 * the till and enter their own PIN; the till's device token must be the store's registered device.
 */
export const TillVoidDecisionIn = z
  .object({
    managerUserId: z.uuid(),
    pin: z.string().regex(/^\d{6}$/),
    decision: z.enum(['approve', 'reject']),
    comment: z.string().trim().max(2000).optional(),
  })
  .strict();

export const SendReceiptIn = z.object({ channel: z.enum(['whatsapp', 'email']) }).strict();

export const LookupQuery = z
  .object({
    receipt: z.string().trim().min(1).max(24).optional(),
    invoice: z.string().trim().min(1).max(16).optional(),
    phone: phone.optional(),
    locationId: z.uuid().optional(),
  })
  .refine((v) => v.receipt || v.invoice || v.phone, 'receipt, invoice or phone is required');

export const SaleListQuery = z.object({
  sessionId: z.uuid().optional(),
  locationId: z.uuid().optional(),
  status: z.enum(['cart', 'completed', 'voided', 'abandoned']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ---------- returns and exchanges ----------
export const ReturnIn = z
  .object({
    sessionId: z.uuid(),
    originalSaleId: z.uuid(),
    /** Needed only when the original sale had no customer: customer tagging is mandatory for returns. */
    phone: phone.optional(),
  })
  .strict();

export const ReturnLineIn = z
  .object({
    originalSaleLineId: z.uuid(),
    qty: z.number().int().min(1).max(999),
    reasonCode: z.string().min(1).max(20),
    note: z.string().trim().max(500).optional(),
    inspectionOutcome: z.enum(['resaleable', 'damaged', 'rejected']).optional(),
  })
  .strict();

export const InspectIn = z
  .object({
    lines: z
      .array(z.object({ lineId: z.uuid(), outcome: z.enum(['resaleable', 'damaged', 'rejected']) }).strict())
      .min(1),
  })
  .strict();

// ---------- stock ----------
export const GroupEnquiryQuery = z
  .object({ sku: z.uuid().optional(), barcode: z.string().min(1).max(50).optional() })
  .refine((v) => v.sku || v.barcode, 'sku or barcode is required');
export const SimilarQuery = z.object({
  sku: z.uuid(),
  location: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
