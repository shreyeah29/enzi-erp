import { Decimal } from '@enzi/domain-kernel';
import { describe, expect, it } from 'vitest';
import { assertOnline, findPriceFields, offlineReason } from './pos-guards.js';
import { applyCash, cashRounding, lineTax, proRata, splitGst } from './pos-math.js';
import { SessionMachine } from './session.service.js';

describe('POS tax and rounding', () => {
  it('carves GST out of a tax-inclusive price', () => {
    const t = lineTax('1050', 2, '5', '0', true);
    expect(t.net.toFixed(2)).toBe('2100.00');
    expect(t.taxable.toFixed(2)).toBe('2000.00');
    expect(t.tax.toFixed(2)).toBe('100.00');
  });
  it('adds GST on top of a tax-exclusive price', () => {
    const t = lineTax('1000', 1, '18', '0', false);
    expect(t.net.toFixed(2)).toBe('1180.00');
  });
  it('splits GST into CGST and SGST that add up', () => {
    const s = splitGst('100.01');
    expect(s.cgst.add(s.sgst).toFixed(2)).toBe('100.01');
  });
  it('rounds cash to the nearest rupee, and only for cash', () => {
    expect(cashRounding('999.50', true).toFixed(2)).toBe('0.50');
    expect(cashRounding('999.49', true).toFixed(2)).toBe('-0.49');
    expect(cashRounding('999.49', false).isZero()).toBe(true);
  });
  it('applies cash tendered and gives change', () => {
    const c = applyCash('2000', '1500');
    expect([c.applied.toFixed(2), c.change.toFixed(2)]).toEqual(['1500.00', '500.00']);
    expect(applyCash('500', '1500').change.isZero()).toBe(true);
  });
  it('takes a pro-rata share for partial returns', () => {
    expect(proRata('300', 1, 3).toFixed(2)).toBe('100.00');
    expect(proRata(Decimal.of('100'), 0, 0).isZero()).toBe(true);
  });
});

describe('AC-27 no price fields', () => {
  it('finds discount, price and override fields at any depth', () => {
    expect(findPriceFields({ qty: 1, skuId: 'x' })).toEqual([]);
    expect(findPriceFields({ discountPct: 10 })).toEqual(['discountPct']);
    expect(findPriceFields({ lines: [{ unitPrice: '1' }] })).toEqual(['lines[0].unitPrice']);
    expect(findPriceFields({ priceOverride: true })).toEqual(['priceOverride']);
  });
});

describe('AC-28 online only', () => {
  const now = Date.parse('2026-12-04T10:00:00Z');
  it('accepts a live completion', () => {
    expect(offlineReason({ clientTimestamp: '2026-12-04T09:59:50Z' }, {}, now)).toBeNull();
  });
  it('refuses queue markers and stale or future timestamps', () => {
    expect(offlineReason({ offline: true }, {}, now)).toMatch(/offline/);
    expect(
      offlineReason({ clientTimestamp: '2026-12-04T09:59:50Z' }, { 'x-offline-queued': '1' }, now),
    ).toMatch(/header/);
    expect(offlineReason({ clientTimestamp: '2026-12-04T09:00:00Z' }, {}, now)).toMatch(/too long ago/);
    expect(offlineReason({ clientTimestamp: '2026-12-04T10:10:00Z' }, {}, now)).toMatch(/ahead/);
    expect(() => assertOnline({ queuedAt: '2026-12-04T09:00:00Z' }, {}, now)).toThrow(
      /Waiting for connection/,
    );
  });
});

describe('session state machine', () => {
  it('allows open → closing → closed → reconciled only', () => {
    expect(SessionMachine.can('open', 'start_close')).toBe(true);
    expect(SessionMachine.can('open', 'close')).toBe(false);
    expect(SessionMachine.can('closing', 'close')).toBe(true);
    expect(SessionMachine.can('closed', 'reconcile')).toBe(true);
    expect(SessionMachine.can('open', 'reconcile')).toBe(false);
  });
});
