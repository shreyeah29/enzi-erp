import { Decimal, StateMachine } from '@enzi/domain-kernel';

/** Pure OMS rules (spec §4.12, §5.15.1). Kept free of I/O so they are unit-tested on their own. */

export type LineStatus =
  | 'pending_payment'
  | 'confirmed'
  | 'allocated'
  | 'picked'
  | 'packed'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'returned';
type LineAction =
  'pay' | 'allocate' | 'pick' | 'pack' | 'ship' | 'deliver' | 'cancel' | 'reallocate' | 'return';

/** Per-line lifecycle. Cancel and size change are allowed only before `packed` (DQ 7.8, AC-36). */
export const LineMachine = new StateMachine<LineStatus, LineAction>('Order line', {
  pay: { from: ['pending_payment'], to: 'confirmed' },
  allocate: { from: ['confirmed'], to: 'allocated' },
  pick: { from: ['allocated'], to: 'picked' },
  pack: { from: ['allocated', 'picked'], to: 'packed' },
  ship: { from: ['allocated', 'picked', 'packed'], to: 'shipped' },
  deliver: { from: ['shipped'], to: 'delivered' },
  cancel: { from: ['pending_payment', 'confirmed', 'allocated', 'picked'], to: 'cancelled' },
  /** A size change takes the line off its fulfilment: it waits for a new one. */
  reallocate: { from: ['confirmed', 'allocated', 'picked'], to: 'confirmed' },
  return: { from: ['shipped', 'delivered'], to: 'returned' },
});

/** Statuses in which the customer may still cancel or change size (before packed). */
export const CHANGEABLE: readonly LineStatus[] = ['confirmed', 'allocated', 'picked'];

export type FulfilmentStatus =
  | 'created'
  | 'picking'
  | 'packed'
  | 'handed_over'
  | 'in_transit'
  | 'out_for_delivery'
  | 'delivered'
  | 'delivery_failed'
  | 'rto_initiated'
  | 'rto_received'
  | 'cancelled';
export type FulfilmentAction =
  | 'start_picking'
  | 'pack'
  | 'hand_over'
  | 'in_transit'
  | 'out_for_delivery'
  | 'deliver'
  | 'fail'
  | 'rto'
  | 'rto_receive'
  | 'cancel';

const MOVING: FulfilmentStatus[] = ['handed_over', 'in_transit', 'out_for_delivery'];
export const FulfilmentMachine = new StateMachine<FulfilmentStatus, FulfilmentAction>('Fulfilment', {
  start_picking: { from: ['created'], to: 'picking' },
  pack: { from: ['created', 'picking'], to: 'packed' },
  hand_over: { from: ['created', 'picking', 'packed'], to: 'handed_over' },
  in_transit: { from: ['handed_over', 'delivery_failed'], to: 'in_transit' },
  out_for_delivery: { from: [...MOVING, 'delivery_failed'], to: 'out_for_delivery' },
  deliver: { from: [...MOVING, 'delivery_failed'], to: 'delivered' },
  fail: { from: MOVING, to: 'delivery_failed' },
  rto: { from: [...MOVING, 'delivery_failed'], to: 'rto_initiated' },
  rto_receive: { from: ['rto_initiated'], to: 'rto_received' },
  cancel: { from: ['created', 'picking'], to: 'cancelled' },
});

export type OrderStatus =
  | 'pending_payment'
  | 'payment_failed'
  | 'confirmed'
  | 'partially_cancelled'
  | 'partially_shipped'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'closed';
type OrderAction =
  'pay' | 'fail_payment' | 'partially_cancel' | 'partially_ship' | 'ship' | 'deliver' | 'cancel' | 'close';

/** Order lifecycle (spec §5.15.1). The order follows its lines: `deriveOrderStatus` picks the target. */
export const OrderMachine = new StateMachine<OrderStatus, OrderAction>('Online order', {
  // A capture after the payment window still revives the order if stock can be reserved (§6.8).
  pay: { from: ['pending_payment', 'payment_failed'], to: 'confirmed' },
  fail_payment: { from: ['pending_payment'], to: 'payment_failed' },
  partially_cancel: { from: ['confirmed', 'partially_cancelled'], to: 'partially_cancelled' },
  partially_ship: {
    from: ['confirmed', 'partially_cancelled', 'partially_shipped'],
    to: 'partially_shipped',
  },
  ship: { from: ['confirmed', 'partially_cancelled', 'partially_shipped'], to: 'shipped' },
  deliver: { from: ['partially_shipped', 'shipped'], to: 'delivered' },
  cancel: {
    from: ['pending_payment', 'payment_failed', 'confirmed', 'partially_cancelled'],
    to: 'cancelled',
  },
  close: { from: ['partially_shipped', 'shipped', 'delivered', 'cancelled'], to: 'closed' },
});

export const ORDER_ACTION_FOR: Record<OrderStatus, OrderAction | null> = {
  pending_payment: null,
  payment_failed: 'fail_payment',
  confirmed: 'pay',
  partially_cancelled: 'partially_cancel',
  partially_shipped: 'partially_ship',
  shipped: 'ship',
  delivered: 'deliver',
  cancelled: 'cancel',
  closed: 'close',
};

/** The order status its lines imply (for a paid order). */
export function deriveOrderStatus(lines: LineStatus[]): OrderStatus {
  const live = lines.filter((s) => s !== 'cancelled');
  if (!live.length) return 'cancelled';
  if (live.every((s) => s === 'pending_payment')) return 'pending_payment';
  const gone = (s: LineStatus) => s === 'shipped' || s === 'delivered' || s === 'returned';
  if (live.every((s) => s === 'returned')) return 'closed';
  if (live.every((s) => s === 'delivered' || s === 'returned')) return 'delivered';
  if (live.every(gone)) return 'shipped';
  if (live.some(gone)) return 'partially_shipped';
  return live.length < lines.length ? 'partially_cancelled' : 'confirmed';
}

/** OD-21: free shipping unless a charge band applies (the lowest `order_value_below` above the items total). */
export function shippingCharge(itemsTotal: Decimal, bands: { below: string; charge: string }[]): Decimal {
  const hit = bands.filter((b) => itemsTotal.lt(b.below)).sort((a, b) => Decimal.of(a.below).cmp(b.below))[0];
  return hit ? Decimal.of(hit.charge) : Decimal.ZERO;
}

/** GST included in a tax-inclusive price: price × rate / (100 + rate), rounded to paise. */
export function includedTax(lineTotal: Decimal, ratePct: string): Decimal {
  const r = Decimal.of(ratePct);
  if (r.isZero()) return Decimal.ZERO;
  return lineTotal.mul(r).div(r.add(100)).round(2);
}

/**
 * Refund for cancelled lines (§4.12 (c)): the line totals, plus the shipping charge when nothing is left to ship.
 * Never more than what was paid and not yet refunded.
 */
export function refundAmount(v: {
  cancelledLineTotals: string[];
  shippingCharge: string;
  orderFullyCancelled: boolean;
  paid: string;
  alreadyRefunded: string;
}): Decimal {
  let amt = Decimal.sum(v.cancelledLineTotals);
  if (v.orderFullyCancelled) amt = amt.add(v.shippingCharge);
  const left = Decimal.of(v.paid).sub(v.alreadyRefunded);
  return Decimal.min(amt, Decimal.max(left, Decimal.ZERO));
}

/** Business date in India (YYYY-MM-DD, IST). */
export const IST_DATE = (d: Date = new Date()) =>
  new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
