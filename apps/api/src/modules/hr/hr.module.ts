import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { ApprovalService } from '../../platform/wf/approval.service.js';
import { EmployeeService } from './employee.service.js';
import { CLAIM_SUBJECT, ExpenseService } from './expense.service.js';
import { HrAdminController, HrFieldController } from './hr.controller.js';
import { TOPUP_SUBJECT, TRIP_SUBJECT, TripService } from './trip.service.js';

/**
 * HR: People & Expenses (spec §4.17). M2 delivers HR core: employees, restricted compensation and bank details, trips,
 * Founder-only allowance top-ups and expense claims. Attendance and payroll inputs follow in M4 (OD-12, OD-43).
 */
@Module({
  controllers: [HrAdminController, HrFieldController],
  providers: [EmployeeService, TripService, ExpenseService],
  exports: [EmployeeService, TripService, ExpenseService],
})
export class HrModule implements OnModuleInit {
  constructor(
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(TripService) private readonly trips: TripService,
    @Inject(ExpenseService) private readonly expenses: ExpenseService,
  ) {}

  onModuleInit() {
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
