import { Decimal } from '@enzi/domain-kernel';
import { describe, expect, it } from 'vitest';
import {
  allocateCharge,
  AllocationError,
  costPlus,
  defaultBasis,
  defaultPayer,
  defaultRecoverable,
  discrepancyLifecycle,
  finaliseBlockers,
  missingDocuments,
  receiptDifferences,
  shipmentLifecycle,
} from './lgx.rules.js';

const line = (id: string, qty: number, weight: string | null, value: string) => ({
  id,
  qty: Decimal.of(qty),
  weightKg: weight === null ? null : Decimal.of(weight),
  value: Decimal.of(value),
});

describe('shipment lifecycle (§5.11.1)', () => {
  it('follows planned -> booked -> departed -> arrived -> customs_cleared -> received -> costed -> closed', () => {
    let s = 'planned' as Parameters<typeof shipmentLifecycle.transition>[0];
    for (const a of ['book', 'depart', 'arrive', 'clear', 'receive', 'finalise', 'close'] as const) {
      const r = shipmentLifecycle.transition(s, a);
      expect(r.ok).toBe(true);
      if (r.ok) s = r.value;
    }
    expect(s).toBe('closed');
  });
  it('refuses skipped steps and late cancellation', () => {
    expect(shipmentLifecycle.can('planned', 'depart')).toBe(false);
    expect(shipmentLifecycle.can('departed', 'clear')).toBe(false);
    expect(shipmentLifecycle.can('customs_cleared', 'finalise')).toBe(false);
    expect(shipmentLifecycle.can('departed', 'cancel')).toBe(false);
    expect(shipmentLifecycle.allowedActions('booked').sort()).toEqual(['cancel', 'depart']);
  });
});

describe('discrepancy lifecycle', () => {
  it('closes only through a resolution; settling needs a claim', () => {
    expect(discrepancyLifecycle.can('open', 'settle')).toBe(false);
    expect(discrepancyLifecycle.can('claimed', 'settle')).toBe(true);
    expect(discrepancyLifecycle.can('open', 'write_off')).toBe(true);
    expect(discrepancyLifecycle.can('settled', 'write_off')).toBe(false);
  });
});

describe('documents (AC-18)', () => {
  it('lists the missing mandatory documents', () => {
    expect(missingDocuments(['commercial_invoice', 'packing_list', 'bl_awb'])).toEqual([
      'certificate_of_origin',
      'bill_of_entry',
      'insurance_certificate',
      'inspection_certificate',
    ]);
  });
});

describe('charge defaults (DQ 5.3, 5.6, OD-31)', () => {
  it('freight by weight paid by SG, duty by value paid by IN, import IGST recoverable', () => {
    const e = { buyer: 'SG', importer: 'IN' };
    expect([defaultBasis('freight'), defaultPayer('freight', e)]).toEqual(['weight', 'SG']);
    expect([defaultBasis('duty_bcd'), defaultPayer('duty_bcd', e)]).toEqual(['value', 'IN']);
    expect(defaultBasis('insurance')).toBe('value');
    expect(defaultRecoverable('import_igst')).toBe(true);
    expect(defaultRecoverable('duty_bcd')).toBe(false);
  });
  it('finalisation needs every expected charge actual or waived, and none estimated', () => {
    expect(
      finaliseBlockers([
        { charge_type: 'freight', status: 'actual' },
        { charge_type: 'insurance', status: 'estimated' },
      ]),
    ).toEqual({ estimated: 1, missing: ['insurance', 'clearance'] });
    expect(
      finaliseBlockers([
        { charge_type: 'freight', status: 'actual' },
        { charge_type: 'insurance', status: 'waived' },
        { charge_type: 'clearance', status: 'actual' },
      ]),
    ).toEqual({ estimated: 0, missing: [] });
  });
});

describe('allocation (AC-20)', () => {
  const lines = [line('a', 30, '7.5', '150'), line('b', 10, '7.5', '50'), line('c', 30, '7.5', '150')];

  it('allocates by weight and by value with Σ = amount exactly (largest remainder)', () => {
    const byWeight = allocateCharge(Decimal.of('8400'), lines, 'weight');
    expect(byWeight.map((p) => p.amount.toFixed(2))).toEqual(['2800.00', '2800.00', '2800.00']);
    const byValue = allocateCharge(Decimal.of('1000'), lines, 'value');
    expect(byValue.map((p) => p.amount.toFixed(2))).toEqual(['428.57', '142.86', '428.57']);
    const odd = allocateCharge(Decimal.of('100'), lines, 'weight');
    expect(odd.map((p) => p.amount.toFixed(2))).toEqual(['33.34', '33.33', '33.33']);
    for (const parts of [byWeight, byValue, odd])
      expect(Decimal.sum(parts.map((p) => p.amount)).toFixed(2)).toBe(
        parts === byValue ? '1000.00' : parts === odd ? '100.00' : '8400.00',
      );
  });
  it('by qty, and refuses a missing weight or an all-zero basis', () => {
    expect(allocateCharge(Decimal.of('70'), lines, 'qty').map((p) => p.amount.toFixed(2))).toEqual([
      '30.00',
      '10.00',
      '30.00',
    ]);
    expect(() => allocateCharge(Decimal.of('1'), [line('x', 1, null, '1')], 'weight')).toThrow(
      AllocationError,
    );
    expect(() => allocateCharge(Decimal.of('1'), [line('x', 1, '1', '0')], 'value')).toThrow(/zero/);
  });
});

describe('transfer price and receipt differences', () => {
  it('cost plus markup [ASM OD-07]', () => {
    expect(costPlus(Decimal.of('10.125'), '12.5').toFixed(4)).toBe('11.3906');
    expect(costPlus(Decimal.of('8'), '0').toFixed(4)).toBe('8.0000');
  });
  it('short, excess and damaged per line', () => {
    expect(receiptDifferences({ shipped: 20, received: 18, damaged: 0 })).toEqual([
      { type: 'short', qty: 2 },
    ]);
    expect(receiptDifferences({ shipped: 10, received: 11, damaged: 1 })).toEqual([
      { type: 'excess', qty: 1 },
      { type: 'damaged', qty: 1 },
    ]);
    expect(receiptDifferences({ shipped: 5, received: 5, damaged: 0 })).toEqual([]);
  });
});
