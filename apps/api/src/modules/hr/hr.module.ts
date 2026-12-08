import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { ReencryptService } from '../../platform/iam/reencrypt.service.js';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { ApprovalService } from '../../platform/wf/approval.service.js';
import { CtlModule, ExceptionService } from '../ctl/index.js';
import { AttendanceService } from './attendance.service.js';
import { EmployeeService } from './employee.service.js';
import { CLAIM_SUBJECT, ExpenseService } from './expense.service.js';
import {
  HrAdminController,
  HrAttendanceController,
  HrFieldController,
  HrPayrollController,
  HrStoreController,
} from './hr.controller.js';
import { PayrollService } from './payroll.service.js';
import { RosterService } from './roster.service.js';
import { TOPUP_SUBJECT, TRIP_SUBJECT, TripService } from './trip.service.js';

/**
 * HR: People & Expenses (spec §4.17). M2: employees, restricted compensation and bank details, trips, Founder-only
 * allowance top-ups and expense claims. M4: shifts, rosters and holidays, punches and corrections, attendance days,
 * monthly payroll periods with locked inputs, CSV export and results import (OD-12, OD-43). HR also tells CTL who an
 * exception owner's line manager is, so overdue exceptions reach the manager.
 */
@Module({
  imports: [CtlModule],
  controllers: [
    HrAdminController,
    HrAttendanceController,
    HrPayrollController,
    HrFieldController,
    HrStoreController,
  ],
  providers: [EmployeeService, TripService, ExpenseService, RosterService, AttendanceService, PayrollService],
  exports: [EmployeeService, TripService, ExpenseService, AttendanceService, PayrollService],
})
export class HrModule implements OnModuleInit {
  constructor(
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(TripService) private readonly trips: TripService,
    @Inject(ExpenseService) private readonly expenses: ExpenseService,
    @Inject(EmployeeService) private readonly employees: EmployeeService,
    @Inject(AttendanceService) private readonly attendance: AttendanceService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(ReencryptService) private readonly reencrypt: ReencryptService,
  ) {}

  onModuleInit() {
    // §13.3 key rotation: compensation, bank details and payroll results (plt.reencrypt).
    this.reencrypt.register({ table: 'hr.compensation', columns: ['amount_enc'], storage: 'bytea' });
    this.reencrypt.register({
      table: 'hr.employee_bank',
      columns: ['account_no_enc', 'ifsc_swift_enc'],
      storage: 'bytea',
    });
    this.reencrypt.register({
      table: 'hr.payroll_result',
      columns: ['gross_enc', 'net_enc', 'employer_cost_enc'],
      storage: 'bytea',
    });
    // CTL escalation also notifies the exception owner's line manager (reporting lines live in HR).
    this.exceptions.registerManagerResolver((userId) => this.employees.managerOf(userId));
    this.scheduler.register({
      code: 'hr.attendance_derive',
      dailyAt: '01:30',
      run: async () => ({ days: await this.attendance.deriveYesterday() }),
    });
    this.approvals.registerHandler(TRIP_SUBJECT, {
      onApproved: (o) => this.trips.onTripDecided(o, true),
      onRejected: (o) => this.trips.onTripDecided(o, false),
    });
    this.approvals.registerHandler(TOPUP_SUBJECT, {
      onApproved: (o) => this.trips.onTopupDecided(o, true),
      onRejected: (o) => this.trips.onTopupDecided(o, false),
    });
    this.approvals.registerHandler(CLAIM_SUBJECT, {
      onApproved: (o) => this.expenses.onDecided(o, true),
      onRejected: (o) => this.expenses.onDecided(o, false),
    });
  }
}
