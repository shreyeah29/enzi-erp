/**
 * OMS public API (spec §4.12). Other modules use only these exports.
 *
 * - `OrderService.view(orderId)`, `cancelLines(orderId, lineIds, {initiatedBy, reasonCode, note})` (CS / RTN).
 * - RTN (§6.9): `OrderService.returnable({orderId | orderNo}, customerId?)`, `markLinesReturned(orderId, lineIds)`,
 *   `createExchangeOrder(...)` (held: unpaid, unreserved), `releaseExchangeOrder(orderId, {returnNo, locationId})`,
 *   `cancelExchangeOrder(orderId, note)`, `notifyReturn(orderId, 'returnReceived' | 'refundIssued', vars)`.
 * - `CustomerSession.require(headers)`: the storefront customer token (for `/commerce/me/...` routes of other modules).
 * - `FulfilmentService.get(id)`, `forOrder(orderId)`.
 * - `PAYMENT_GATEWAY` / `COURIER` ports (spec §9.1) with the local `FakePaymentGateway` / `FakeCourier` adapters.
 *
 * Events published: `om.order.paid` (settlement `exchange` for a released exchange order, paid by the returned goods),
 * `om.order_line.cancelled`, `om.order_line.size_changed`,
 * `om.fulfilment.shipped` {fulfilmentLocationId, locationId, businessDate, lines[{skuId, qty, ...}]},
 * `om.fulfilment.out_for_delivery`, `om.fulfilment.delivered` {customerId, fulfilmentId, netPaidAmount,
 * pointsEligibleAmount}, `om.fulfilment.delivery_failed`, `om.fulfilment.rto_received` {..., lines, cancellationId,
 * refund {method, amount}} (the RTO refund per OD-09; no `om.order_line.cancelled` for returned lines).
 * Events consumed: `wms.pick_list.completed`, `wms.package.dispatched`, `wms.receipt.completed` (source `rto`).
 */
export { OmsModule } from './oms.module.js';
export { OrderService } from './order.service.js';
export { FulfilmentService } from './fulfilment.service.js';
export { CatalogueService } from './catalogue.service.js';
export { CustomerSession } from './customer-session.js';
export {
  PAYMENT_GATEWAY,
  COURIER,
  PAYMENT_METHODS,
  FakePaymentGateway,
  FakeCourier,
  type PaymentGatewayPort,
  type CourierPort,
} from './ports.js';
