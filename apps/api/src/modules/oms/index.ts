/**
 * OMS public API (spec §4.12). Other modules use only these exports.
 *
 * - `OrderService.view(orderId)`, `cancelLines(orderId, lineIds, {initiatedBy, reasonCode, note})` (CS / RTN).
 * - `FulfilmentService.get(id)`, `forOrder(orderId)`.
 * - `PAYMENT_GATEWAY` / `COURIER` ports (spec §9.1) with the local `FakePaymentGateway` / `FakeCourier` adapters.
 *
 * Events published: `om.order.paid`, `om.order_line.cancelled`, `om.order_line.size_changed`,
 * `om.fulfilment.shipped` {fulfilmentLocationId, locationId, businessDate, lines[{skuId, qty, ...}]},
 * `om.fulfilment.out_for_delivery`, `om.fulfilment.delivered` {customerId, fulfilmentId, netPaidAmount,
 * pointsEligibleAmount}, `om.fulfilment.delivery_failed`, `om.fulfilment.rto_received`.
 * Events consumed: `wms.pick_list.completed`, `wms.package.dispatched`, `wms.receipt.completed` (source `rto`).
 */
export { OmsModule } from './oms.module.js';
export { OrderService } from './order.service.js';
export { FulfilmentService } from './fulfilment.service.js';
export { CatalogueService } from './catalogue.service.js';
export {
  PAYMENT_GATEWAY,
  COURIER,
  PAYMENT_METHODS,
  FakePaymentGateway,
  FakeCourier,
  type PaymentGatewayPort,
  type CourierPort,
} from './ports.js';
