/**
 * Public surface of CTL (spec §4.18). Other modules import only from here.
 *
 * - `ExceptionService.raise(...)` / `resolveForSource(...)`: the exception register.
 * - `DashboardService.morning(q)` / `compute(date, filter)`: the morning dashboard (AC-44).
 * - `ReportPackService`: scheduled report packs; `KpiService`: KPI definitions.
 *
 * Events published: `ctl.exception.raised` / `.overdue`, `ctl.report_run.completed` {reportCode, scheduleId, trigger,
 * slotKey, legalEntityId, parameters, fileIds, delivered, skipped}.
 * Events consumed: `fin.period.soft_closed` {legalEntityId, startDate, endDate} (monthly P&L pack).
 */
export { CtlModule } from './ctl.module.js';
export { ExceptionService, type ManagerResolver } from './exception.service.js';
export { DashboardService, type DashboardFilter } from './dashboard.service.js';
export { KpiService } from './kpi.service.js';
export { ReportPackService } from './report-pack.service.js';
