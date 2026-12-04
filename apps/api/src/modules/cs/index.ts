/**
 * CS public API (spec §4.15). Other modules use only these exports.
 *
 * - `CaseService.openSystemCase({caseType, categoryCode?, customerId?, relatedType, relatedId, subject, description?,
 *   priority?, locationId?})`: opens a system case (for example RTN after a rejected return inspection), or adds a note
 *   to the open system case for the same document. Returns `{id, created}`.
 *
 * Events consumed: `om.fulfilment.delivery_failed`, `om.fulfilment.rto_received` (payload fields read: fulfilmentId,
 * fulfilmentNo | orderNo, customerId, attemptNo, reason | failureReason, locationId; all optional, the aggregate id is
 * the fulfilment id).
 * Events published: `cs.case.opened` {caseNo, caseType, source, customerId, relatedType, relatedId, priority, rating,
 * assignedTo, locationId}, `cs.case.resolved` {caseNo, caseType, customerId, categoryId, relatedType, relatedId,
 * resolutionMinutes, slaBreached}, `cs.case.assigned`, `cs.case.closed`, `cs.case.sla_breached`.
 */
export { CsModule } from './cs.module.js';
export { CASE_SUBJECT, CaseService, type SystemCaseIn } from './case.service.js';
