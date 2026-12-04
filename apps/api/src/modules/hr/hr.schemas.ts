import { z } from 'zod';

const money = z
  .union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().nonnegative()])
  .transform((v) => String(v));
const positiveMoney = money.refine((v) => Number(v) > 0, 'must be greater than zero');
const currency = z
  .string()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/);
const country = z
  .string()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/);

export const EmploymentType = z.enum(['full_time', 'contract', 'per_visit_inspector']);

export const EmployeeIn = z.object({
  employeeNo: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9_-]{0,29}$/),
  legalEntityId: z.uuid(),
  userId: z.uuid().nullish(),
  fullName: z.string().trim().min(1).max(160),
  personalPhone: z.string().max(30).nullish(),
  personalEmail: z.email().max(200).nullish(),
  employmentType: EmploymentType,
  jobTitle: z.string().max(120).nullish(),
  department: z.string().max(120).nullish(),
  locationId: z.uuid().nullish(),
  countryCode: country,
  managerEmployeeId: z.uuid().nullish(),
  startDate: z.iso.date(),
  endDate: z.iso.date().nullish(),
});
export type EmployeeIn = z.infer<typeof EmployeeIn>;

export const EmployeePatch = EmployeeIn.omit({ employeeNo: true, legalEntityId: true })
  .partial()
  .extend({ status: z.enum(['active', 'inactive', 'exited']).optional() });

export const EmployeeListQuery = z.object({
  search: z.string().optional(),
  status: z.enum(['active', 'inactive', 'exited']).optional(),
  legalEntityId: z.uuid().optional(),
  managerEmployeeId: z.uuid().optional(),
  includeCompensation: z.stringbool().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

export const CompensationIn = z.object({
  payBasis: z.enum(['monthly', 'per_visit', 'daily']),
  amount: positiveMoney,
  currency,
  effectiveFrom: z.iso.date(),
  note: z.string().max(300).optional(),
});

export const BankIn = z.object({
  bankName: z.string().min(1).max(120),
  accountNo: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9 -]{4,40}$/),
  ifscSwift: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{8,11}$/),
});

export const TripIn = z.object({
  /** Admin only: create for another employee. Field users always create for themselves. */
  employeeId: z.uuid().optional(),
  purpose: z.string().trim().min(1).max(300),
  destinationCountry: country,
  destinationCity: z.string().trim().min(1).max(120),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  allowanceAmount: money,
  currency: currency.optional(),
});

export const TripListQuery = z.object({
  employeeId: z.uuid().optional(),
  status: z.enum(['draft', 'submitted', 'approved', 'rejected', 'cancelled', 'closed']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const TopupIn = z.object({
  amount: positiveMoney,
  reason: z.string().trim().min(1).max(500),
});

export const ClaimIn = z.object({
  tripId: z.uuid().nullish(),
  claimDate: z.iso.date().optional(),
  description: z.string().max(500).optional(),
});

export const ExpenseCategory = z.enum(['travel', 'hotel', 'meals', 'local_conveyance']);

export const LineIn = z.object({
  category: ExpenseCategory,
  spendDate: z.iso.date(),
  description: z.string().max(300).optional(),
  amount: positiveMoney,
  currency,
  /** A confirmed upload (POST /admin/files then /confirm). Required per OD-13 unless under the threshold. */
  receiptFileId: z.uuid().optional(),
});

export const ClaimListQuery = z.object({
  employeeId: z.uuid().optional(),
  tripId: z.uuid().optional(),
  status: z
    .enum(['draft', 'submitted', 'manager_approved', 'rejected', 'included_in_payroll', 'paid'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const SettingIn = z.object({ receiptRequiredAbove: money });

// ---------- attendance (M4, OD-43) ----------

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use YYYY-MM');
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');
const direction = z.enum(['in', 'out']);

export const ShiftIn = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9_-]{0,19}$/),
  name: z.string().trim().min(1).max(80),
  startTime: hhmm,
  endTime: hhmm,
  breakMinutes: z.number().int().min(0).max(240).default(0),
  active: z.boolean().default(true),
});

export const ShiftAssignmentIn = z.object({
  shiftId: z.uuid(),
  effectiveFrom: z.iso.date(),
  /** 0 = Sunday … 6 = Saturday. [ASM OD-43] default: Sunday off. */
  weeklyOffDays: z.array(z.number().int().min(0).max(6)).max(7).default([0]),
});

export const HolidayIn = z.object({
  legalEntityId: z.uuid(),
  locationId: z.uuid().nullish(),
  holidayDate: z.iso.date(),
  name: z.string().trim().min(1).max(120),
});

export const HolidayQuery = z.object({
  legalEntityId: z.uuid().optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});

/** Field app check-in / check-out (method `app`). */
export const SelfPunchIn = z.object({
  direction,
  locationId: z.uuid().optional(),
  geoLat: z.number().min(-90).max(90).optional(),
  geoLng: z.number().min(-180).max(180).optional(),
  deviceRef: z.string().max(80).optional(),
});

/** Store PWA punch at a store or warehouse (method `app`, location required). */
export const StorePunchIn = SelfPunchIn.extend({ locationId: z.uuid() });

/** HR manual punch (method `manual`). */
export const ManualPunchIn = z.object({
  employeeId: z.uuid(),
  punchedAt: z.iso.datetime({ offset: true }),
  direction,
  locationId: z.uuid().nullish(),
  note: z.string().trim().min(1).max(300),
});

/** Biometric device import (method `biometric`), I10. Unknown employee numbers are reported, not fatal. */
export const PunchImportIn = z.object({
  deviceRef: z.string().trim().min(1).max(80),
  locationId: z.uuid().nullish(),
  punches: z
    .array(
      z.object({
        employeeNo: z.string().trim().toUpperCase().min(1).max(30),
        punchedAt: z.iso.datetime({ offset: true }),
        direction,
      }),
    )
    .min(1)
    .max(5000),
});

export const PunchCorrectionIn = z
  .object({
    employeeId: z.uuid(),
    /** The punch being corrected; omit for a missing punch. */
    punchId: z.uuid().optional(),
    correctedTime: z.iso.datetime({ offset: true }),
    /** Required for a missing punch; defaults to the original punch's direction. */
    direction: direction.optional(),
    reason: z.string().trim().min(3).max(500),
  })
  .refine((v) => v.punchId || v.direction, { message: 'direction is required for a missing punch' });

export const AttendanceQuery = z.object({
  employeeId: z.uuid().optional(),
  legalEntityId: z.uuid().optional(),
  from: z.iso.date(),
  to: z.iso.date(),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

export const SelfAttendanceQuery = z.object({ from: z.iso.date(), to: z.iso.date() });

export const SummaryQuery = z.object({ legalEntityId: z.uuid(), month });

export const DeriveIn = z.object({
  legalEntityId: z.uuid(),
  from: z.iso.date(),
  to: z.iso.date(),
  employeeId: z.uuid().optional(),
});

// ---------- payroll (M4, OD-12) ----------

export const PayrollPeriodIn = z.object({ legalEntityId: z.uuid(), month });

export const PayrollPeriodQuery = z.object({
  legalEntityId: z.uuid().optional(),
  status: z.enum(['open', 'inputs_locked', 'exported', 'results_imported', 'posted']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const PayrollResultsIn = z.object({
  providerRef: z.string().max(80).optional(),
  rows: z
    .array(
      z.object({
        employeeNo: z.string().trim().toUpperCase().min(1).max(30),
        gross: money,
        net: money,
        employerCost: money,
        currency,
        providerRef: z.string().max(80).optional(),
      }),
    )
    .min(1)
    .max(5000),
});
