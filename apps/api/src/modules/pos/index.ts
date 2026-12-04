/**
 * Public surface of POS (spec §4.11, §10). Other modules import only from here (spec §7.3 rule 1).
 *
 * Events published:
 * - `pos.sale.completed` {saleId, saleNo, saleType, sessionId, registerId, locationId, legalEntityId, businessDate
 *   (YYYY-MM-DD, IST), customerId, invoiceNo, grossAmount, taxAmount, netAmount, payableAmount, netPaidAmount,
 *   pointsEligibleAmount, lines [{lineId, skuId, qty, unitPrice, hsnCode, taxRatePct, taxableAmount, taxAmount,
 *   lineNet, pointsAllocatedValue}], tenders [{tenderType, amount, terminalTxnRef, points, storeCreditEntryId}]}.
 *   Lines are the sold lines only (qty > 0). CRM earns on customerId / saleId / pointsEligibleAmount; RPL reads
 *   locationId / businessDate / lines.
 * - `pos.return.completed` {saleId, returnId, customerId, locationId, businessDate, originalSourceType 'pos.sale',
 *   originalSourceId, originalInvoiceNo, creditNoteNo, returnedValue, returnedAmount (CRM earn-base share),
 *   restorePoints, refundToStoreCredit, lines [{lineId, skuId, qty (> 0, returned), originalSaleLineId, lineNet,
 *   taxAmount, pointsAllocatedValue, inspectionOutcome}], rejectedLines}. RTN issues the store credit and reverses / restores points.
 * - `pos.sale.voided`, `pos.session.opened`, `pos.session.closed` {counts, totalDifference}, `pos.session.reconciled`.
 *
 * Ports: `STORE_CREDIT_PORT` (`StoreCreditPort`): RTN binds its store-credit service here.
 */
export { PosModule } from './pos.module.js';
export { SaleService } from './sale.service.js';
export { SessionService } from './session.service.js';
export { RegisterService } from './register.service.js';
export { STORE_CREDIT_PORT, type StoreCreditPort, type StoreCreditSource } from './store-credit.port.js';
