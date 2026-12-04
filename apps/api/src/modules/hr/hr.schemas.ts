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
