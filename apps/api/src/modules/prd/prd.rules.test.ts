import { describe, expect, it } from 'vitest';
import {
  addDays,
  computePenalty,
  daysBetween,
  issueLifecycle,
  milestoneLifecycle,
  penaltyLifecycle,
} from './prd.rules.js';

describe('computePenalty', () => {
  it('per day: rate x days x basis', () => {
    expect(
      computePenalty({ basis: 'per_day', ratePct: '0.5', capPct: '10', daysLate: 4, basisAmount: '1000' }),
    ).toEqual({ units: 4, amount: '20.0000' });
  });
  it('per week counts started weeks and is capped', () => {
    expect(
      computePenalty({ basis: 'per_week', ratePct: '1', capPct: '10', daysLate: 8, basisAmount: '3000' }),
    ).toEqual({ units: 2, amount: '60.0000' });
    expect(
      computePenalty({ basis: 'per_week', ratePct: '5', capPct: '10', daysLate: 30, basisAmount: '3000' }),
    ).toEqual({ units: 5, amount: '300.0000' });
  });
  it('no cap means no limit', () => {
    expect(
      computePenalty({ basis: 'per_day', ratePct: '2', capPct: null, daysLate: 100, basisAmount: '100' }),
    ).toEqual({ units: 100, amount: '200.0000' });
  });
  it('no clause gives null', () => {
    expect(
      computePenalty({ basis: 'none', ratePct: null, capPct: null, daysLate: 5, basisAmount: '100' }),
    ).toBeNull();
    expect(
      computePenalty({ basis: null, ratePct: null, capPct: null, daysLate: 5, basisAmount: '100' }),
    ).toBe(null);
  });
});

describe('dates', () => {
  it('adds and diffs days', () => {
    expect(addDays('2027-02-27', 3)).toBe('2027-03-02');
    expect(daysBetween('2027-02-27', '2027-03-02')).toBe(3);
    expect(daysBetween('2027-03-02', '2027-02-27')).toBe(-3);
  });
});

describe('lifecycles', () => {
  it('milestones', () => {
    expect(milestoneLifecycle.transition('pending', 'complete').ok).toBe(true);
    expect(milestoneLifecycle.transition('late', 'complete').ok).toBe(true);
    expect(milestoneLifecycle.transition('done', 'flag_late').ok).toBe(false);
    expect(milestoneLifecycle.transition('late', 'start').ok).toBe(false);
  });
  it('penalties', () => {
    expect(penaltyLifecycle.transition('calculated', 'confirm').ok).toBe(true);
    expect(penaltyLifecycle.transition('waived', 'confirm').ok).toBe(false);
    expect(penaltyLifecycle.transition('not_applicable', 'waive').ok).toBe(false);
    expect(penaltyLifecycle.transition('confirmed', 'post').ok).toBe(true);
  });
  it('material issues', () => {
    expect(issueLifecycle.transition('draft', 'issue').ok).toBe(true);
    expect(issueLifecycle.transition('issued', 'cancel').ok).toBe(false);
  });
});
