import type { ModuleRoute } from '../../shell/module-route.js';
import { AttendancePage, PayrollPeriodDetailPage, PayrollPeriodsPage } from './AttendancePayrollPages.js';
import { EmployeeDetailPage, EmployeesPage } from './EmployeesPages.js';
import { ClaimDetailPage, ClaimsPage, TripDetailPage, TripsPage } from './TravelPages.js';

export const routes: ModuleRoute[] = [
  { path: '/people/employees', component: EmployeesPage, permission: 'hr.employee.view' },
  { path: '/people/employees/$id', component: EmployeeDetailPage, permission: 'hr.employee.view' },
  { path: '/people/trips', component: TripsPage, permission: 'hr.trip.view' },
  { path: '/people/trips/$id', component: TripDetailPage, permission: 'hr.trip.view' },
  { path: '/people/claims', component: ClaimsPage, permission: 'hr.expense.view' },
  { path: '/people/claims/$id', component: ClaimDetailPage, permission: 'hr.expense.view' },
  { path: '/people/attendance', component: AttendancePage, permission: 'hr.attendance.view' },
  // The list API accepts hr.payroll.manage OR hr.compensation.view; the page checks both itself.
  { path: '/people/payroll', component: PayrollPeriodsPage },
  { path: '/people/payroll/$id', component: PayrollPeriodDetailPage, permission: 'hr.compensation.view' },
];
