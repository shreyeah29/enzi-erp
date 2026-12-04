import { Decimal } from '@enzi/domain-kernel';
import { describe, expect, it } from 'vitest';
import {
  deriveOrderStatus,
  FulfilmentMachine,
  includedTax,
  LineMachine,
  OrderMachine,
  refundAmount,
  shippingCharge,
} from './oms-rules.js';

describe('OMS line machine (AC-36)', () => {
  it('allows cancel before packed and refuses it after', () => {
    for (const s of ['pending_payment', 'confirmed', 'allocated', 'picked'] as const)
      expect(LineMachine.can(s, 'cancel')).toBe(true);
    for (const s of ['packed', 'shipped', 'delivered', 'returned', 'cancelled'] as const)
      expect(LineMachine.can(s, 'cancel')).toBe(false);
    expect(LineMachine.can('packed', 'reallocate')).toBe(false);
    expect(LineMachine.transition('picked', 'reallocate')).toMatchObject({ ok: true, value: 'confirmed' });
  });
});

describe('OMS fulfilment machine (AC-40)', () => {
  it('fails, retries, and returns to origin only from the road', () => {
    expect(FulfilmentMachine.transition('out_for_delivery', 'fail')).toMatchObject({
      value: 'delivery_failed',
    });
    expect(FulfilmentMachine.can('delivery_failed', 'out_for_delivery')).toBe(true);
    expect(FulfilmentMachine.can('delivery_failed', 'rto')).toBe(true);
    expect(FulfilmentMachine.can('created', 'rto')).toBe(false);
    expect(FulfilmentMachine.can('delivered', 'fail')).toBe(false);
    expect(FulfilmentMachine.can('rto_initiated', 'rto_receive')).toBe(true);
  });
});

describe('order status from lines (AC-37)', () => {
  it('derives partial shipment, delivery, cancellation and close', () => {
    expect(deriveOrderStatus(['shipped', 'confirmed'])).toBe('partially_shipped');
    expect(deriveOrderStatus(['shipped', 'cancelled'])).toBe('shipped');
    expect(deriveOrderStatus(['delivered', 'shipped'])).toBe('shipped');
    expect(deriveOrderStatus(['delivered', 'cancelled'])).toBe('delivered');
    expect(deriveOrderStatus(['cancelled', 'cancelled'])).toBe('cancelled');
    expect(deriveOrderStatus(['confirmed', 'cancelled'])).toBe('partially_cancelled');
    expect(deriveOrderStatus(['returned'])).toBe('closed');
    expect(OrderMachine.can('payment_failed', 'pay')).toBe(true);
    expect(OrderMachine.can('shipped', 'cancel')).toBe(false);
  });
});

describe('money rules', () => {
  it('computes shipping bands, included GST and refunds', () => {
    expect(shippingCharge(Decimal.of('500'), []).toFixed(2)).toBe('0.00');
    const bands = [
      { below: '999', charge: '99' },
      { below: '499', charge: '149' },
    ];
    expect(shippingCharge(Decimal.of('400'), bands).toFixed(2)).toBe('149.00');
    expect(shippingCharge(Decimal.of('600'), bands).toFixed(2)).toBe('99.00');
    expect(shippingCharge(Decimal.of('1000'), bands).toFixed(2)).toBe('0.00');
    expect(includedTax(Decimal.of('1050'), '5').toFixed(2)).toBe('50.00');
    expect(
      refundAmount({
        cancelledLineTotals: ['500', '300'],
        shippingCharge: '99',
        orderFullyCancelled: true,
        paid: '899',
        alreadyRefunded: '0',
      }).toFixed(2),
    ).toBe('899.00');
    expect(
      refundAmount({
        cancelledLineTotals: ['500'],
        shippingCharge: '99',
        orderFullyCancelled: false,
        paid: '899',
        alreadyRefunded: '500',
      }).toFixed(2),
    ).toBe('399.00');
  });
});
