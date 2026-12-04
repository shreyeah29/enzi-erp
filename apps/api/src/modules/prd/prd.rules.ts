import { Decimal, StateMachine } from '@enzi/domain-kernel';

/** Today's date in India (business dates are IST, spec §5.1). */
export function todayIst(): string {
  return new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
}

export function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** Whole days from `a` to `b` (positive when b is later). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export type PenaltyBasis = 'per_day' | 'per_week' | 'none';

export interface PenaltyInput {
  basis: PenaltyBasis | null;
  ratePct: string | null;
  capPct: string | null;
  daysLate: number;
  basisAmount: string;
}

export interface PenaltyResult {
  units: number;
  amount: string;
}

/**
 * Delay penalty (spec §4.6 (c)): amount = min(cap, rate × days or weeks late × PO value basis).
 * - `per_week` counts every started week as a full week [ASM: ceil(days / 7)].
 * - Rate and cap are percentages of the basis amount (SRC contract fields `penalty_rate_pct`, `penalty_cap_pct`).
 *   No cap means the computed amount is not limited.
 * - The amount is rounded to 2 decimals (money, half-up).
 * Returns null when the contract has no penalty clause.
 */
export function computePenalty(p: PenaltyInput): PenaltyResult | null {
  if (!p.basis || p.basis === 'none' || p.ratePct === null || p.daysLate <= 0) return null;
  const units = p.basis === 'per_week' ? Math.ceil(p.daysLate / 7) : p.daysLate;
  const basis = Decimal.of(p.basisAmount);
  const raw = basis.mul(p.ratePct).div(100).mul(units);
  const capped = p.capPct === null ? raw : Decimal.min(raw, basis.mul(p.capPct).div(100));
  return { units, amount: capped.round(2).toFixed(4) };
}

export type MilestoneStatus = 'pending' | 'in_progress' | 'done' | 'late';
/** Order milestone lifecycle (spec §5.9 `prd.order_milestone.status`). */
export const milestoneLifecycle = new StateMachine<MilestoneStatus, 'start' | 'flag_late' | 'complete'>(
  'order_milestone',
  {
    start: { from: ['pending'], to: 'in_progress' },
    flag_late: { from: ['pending', 'in_progress'], to: 'late' },
    complete: { from: ['pending', 'in_progress', 'late'], to: 'done' },
  },
);

export type OrderStatus = 'planned' | 'in_production' | 'ex_factory' | 'cancelled';
/** PRD tracking record per PO. */
export const orderLifecycle = new StateMachine<OrderStatus, 'start' | 'ex_factory' | 'cancel'>(
  'production_order',
  {
    start: { from: ['planned'], to: 'in_production' },
    ex_factory: { from: ['planned', 'in_production'], to: 'ex_factory' },
    cancel: { from: ['planned', 'in_production'], to: 'cancelled' },
  },
);

export type DelayStatus = 'open' | 'closed';
export const delayLifecycle = new StateMachine<DelayStatus, 'close'>('delay', {
  close: { from: ['open'], to: 'closed' },
});

export type PenaltyStatus = 'not_applicable' | 'calculated' | 'confirmed' | 'waived' | 'posted';
/** Penalty decision (spec §6.3 "Delay penalty"): the Sourcing Manager confirms or waives; FIN posts. */
export const penaltyLifecycle = new StateMachine<PenaltyStatus, 'confirm' | 'waive' | 'post'>('penalty', {
  confirm: { from: ['calculated'], to: 'confirmed' },
  waive: { from: ['calculated'], to: 'waived' },
  post: { from: ['confirmed'], to: 'posted' },
});

export type IssueStatus = 'draft' | 'issued' | 'cancelled';
export const issueLifecycle = new StateMachine<IssueStatus, 'issue' | 'cancel'>('material_issue', {
  issue: { from: ['draft'], to: 'issued' },
  cancel: { from: ['draft'], to: 'cancelled' },
});
