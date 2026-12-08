/**
 * RTN public API (spec §4.13). Other modules use only these exports.
 *
 * - `StoreCreditService`: the store-credit ledger. POS binds it as its `STORE_CREDIT_PORT` (`available`,
 *   `balance(customerId)`, `redeem(customerId, amount, source)`, `reverse(entryId, source)`); `issue(customerId,
 *   amount, source)` is idempotent per source document; `view(customerId)`.
 * - `ReturnService`: return views (`get`, `list`).
 * - `REVERSE_PICKUP` (`ReversePickupPort`) with the local `FakeReversePickup` adapter (OD-24).
 *
 * Events published:
 * - `rtn.return.received` {returnId, returnNo, channel, customerId, locationId, receiptId, originalType, originalId,
 *   lines [{returnLineId, originalLineId, skuId, qty, qtyReceived}]}.
 * - `rtn.return.completed`, one per document CRM earned on: {returnId, returnNo, channel, customerId, locationId,
 *   originalType, originalId, originalSourceType ('pos.sale' | 'om.fulfilment'), originalSourceId, returnedAmount,
 *   restorePoints, creditAmount, feeAmount '0.00', refundMethod 'store_credit', storeCreditEntryId, creditNoteNo,
 *   lines [{returnLineId, originalLineId, skuId, qty, inspectionOutcome, creditAmount, taxAmount, exchanged}]}.
 *   Emitted for store returns too (CRM does not consume `pos.return.completed`).
 * - `rtn.store_credit.issued` / `.redeemed` / `.reversed` {customerId, accountId, entryId, amount, currency,
 *   sourceType, sourceId, balance, expiresOn?}.
 *
 * Events consumed: `pos.return.completed` (store returns), `om.order_line.cancelled` and `om.fulfilment.rto_received`
 * (refund.method 'store_credit', once per OMS cancellation),
 * `wms.receipt.completed` (sourceType 'customer_return').
 */
export { RtnModule } from './rtn.module.js';
export { StoreCreditService, type CreditSource } from './store-credit.service.js';
export { ReturnService, ReturnMachine } from './return.service.js';
export { REVERSE_PICKUP, FakeReversePickup, type ReversePickupPort } from './ports.js';
