import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { ifMatch } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { AttendanceService } from './attendance.service.js';
import { EmployeeService } from './employee.service.js';
import { ExpenseService } from './expense.service.js';
import * as S from './hr.schemas.js';
import { PayrollService } from './payroll.service.js';
import { RosterService } from './roster.service.js';
import { TripService } from './trip.service.js';

const TopupListQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** Back Office HR (spec §8 "HR": /api/v1/admin/employees, /trips, /allowance-topups, /expense-claims). */
@Controller('admin')
export class HrAdminController {
  constructor(
    @Inject(EmployeeService) private readonly employees: EmployeeService,
    @Inject(TripService) private readonly trips: TripService,
    @Inject(ExpenseService) private readonly expenses: ExpenseService,
  ) {}

  // employees
  @Get('employees') @RequirePermission('hr.employee.view') list(@Query() q: unknown) {
    return this.employees.list(parse(S.EmployeeListQuery, q));
  }
  @Get('employees/export') @RequirePermission('hr.employee.export') export(@Query() q: unknown) {
    return this.employees.export(parse(S.EmployeeListQuery, q));
  }
  @Post('employees') @RequirePermission('hr.employee.manage') create(@Body() b: unknown) {
    return this.employees.create(parse(S.EmployeeIn, b));
  }
  @Get('employees/:id') @RequirePermission('hr.employee.view') get(@Param('id', ParseUUIDPipe) id: string) {
    return this.employees.get(id);
  }
  @Patch('employees/:id')
  @RequirePermission('hr.employee.manage')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') v?: string) {
    return this.employees.update(id, parse(S.EmployeePatch, b), ifMatch(v));
  }

  // compensation and bank (RESTRICTED)
  @Get('employees/:id/compensation')
  @RequirePermission('hr.compensation.view')
  compensation(@Param('id', ParseUUIDPipe) id: string) {
    return this.employees.compensationHistory(id);
  }
  @Post('employees/:id/compensation')
  @RequirePermission('hr.compensation.manage')
  recordCompensation(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.employees.recordCompensation(id, parse(S.CompensationIn, b));
  }
  @Get('employees/:id/bank')
  @RequirePermission('hr.compensation.view')
  bank(@Param('id', ParseUUIDPipe) id: string) {
    return this.employees.bank(id);
  }
  @Put('employees/:id/bank')
  @RequirePermission('hr.compensation.manage')
  setBank(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.employees.setBank(id, parse(S.BankIn, b));
  }

  // trips and top-ups
  @Get('trips') @RequirePermission('hr.trip.view') listTrips(@Query() q: unknown) {
    return this.trips.list(parse(S.TripListQuery, q));
  }
  /** HR raising a trip on behalf of an employee (field users use /field/me/trips). */
  @Post('trips') @RequirePermission('hr.employee.manage') createTrip(@Body() b: unknown) {
    return this.trips.create(parse(S.TripIn, b));
  }
  @Get('trips/:id') @RequirePermission('hr.self.use') getTrip(@Param('id', ParseUUIDPipe) id: string) {
    return this.trips.get(id);
  }
  @Get('allowance-topups') @RequirePermission('hr.trip.view') topups(@Query() q: unknown) {
    return this.trips.listTopups(parse(TopupListQuery, q));
  }

  // claims
  @Get('expense-claims') @RequirePermission('hr.expense.view') listClaims(@Query() q: unknown) {
    return this.expenses.list(parse(S.ClaimListQuery, q));
  }
  @Get('expense-claims/:id')
  @RequirePermission('hr.self.use')
  getClaim(@Param('id', ParseUUIDPipe) id: string) {
    return this.expenses.get(id);
  }

  // settings
  @Get('hr/settings') @RequirePermission('hr.self.use') settings() {
    return this.expenses.settings();
  }
  @Put('hr/settings') @RequirePermission('hr.setting.manage') updateSettings(@Body() b: unknown) {
    return this.expenses.updateSettings(parse(S.SettingIn, b));
  }
}

/** ENZI Field self-service (spec §8 "Field: me/trips, me/claims"). Every staff role holds hr.self.use. */
@Controller('field/me')
export class HrFieldController {
  constructor(
    @Inject(EmployeeService) private readonly employees: EmployeeService,
    @Inject(TripService) private readonly trips: TripService,
    @Inject(ExpenseService) private readonly expenses: ExpenseService,
    @Inject(AttendanceService) private readonly attendance: AttendanceService,
  ) {}

  @Get() @RequirePermission('hr.self.use') profile() {
    return this.employees.myProfile();
  }
  @Get('team') @RequirePermission('hr.self.use') team() {
    return this.employees.myTeam();
  }

  // attendance (spec §8.2 Field "me/punch")
  @Post('punch') @RequirePermission('hr.self.use') punch(@Body() b: unknown) {
    return this.attendance.selfPunch(parse(S.SelfPunchIn, b), 'field');
  }
  @Get('attendance') @RequirePermission('hr.self.use') myAttendance(@Query() q: unknown) {
    return this.attendance.mine(parse(S.SelfAttendanceQuery, q));
  }
  @Get('team/attendance') @RequirePermission('hr.self.use') teamAttendance(@Query() q: unknown) {
    return this.attendance.team(parse(S.SelfAttendanceQuery, q));
  }

  // trips
  @Get('trips') @RequirePermission('hr.self.use') myTrips() {
    return this.trips.mine();
  }
  @Get('team/trips') @RequirePermission('hr.self.use') teamTrips() {
    return this.trips.mine(true);
  }
  @Post('trips') @RequirePermission('hr.self.use') createTrip(@Body() b: unknown) {
    return this.trips.create({ ...parse(S.TripIn, b), employeeId: undefined });
  }
  @Get('trips/:id') @RequirePermission('hr.self.use') trip(@Param('id', ParseUUIDPipe) id: string) {
    return this.trips.get(id);
  }
  @Post('trips/:id/submit')
  @HttpCode(200)
  @RequirePermission('hr.self.use')
  submitTrip(@Param('id', ParseUUIDPipe) id: string) {
    return this.trips.submit(id);
  }
  @Post('trips/:id/cancel')
  @HttpCode(200)
  @RequirePermission('hr.self.use')
  cancelTrip(@Param('id', ParseUUIDPipe) id: string) {
    return this.trips.cancel(id);
  }
  @Post('trips/:id/close')
  @HttpCode(200)
  @RequirePermission('hr.self.use')
  closeTrip(@Param('id', ParseUUIDPipe) id: string) {
    return this.trips.close(id);
  }
  @Post('trips/:id/topups')
  @RequirePermission('hr.self.use')
  topup(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.trips.requestTopup(id, parse(S.TopupIn, b));
  }
  @Post('topups/:id/cancel')
  @HttpCode(200)
  @RequirePermission('hr.self.use')
  cancelTopup(@Param('id', ParseUUIDPipe) id: string) {
    return this.trips.cancelTopup(id);
  }

  // claims
  @Get('claims') @RequirePermission('hr.self.use') myClaims() {
    return this.expenses.mine();
  }
  @Get('team/claims') @RequirePermission('hr.self.use') teamClaims() {
    return this.expenses.mine(true);
  }
  @Post('claims') @RequirePermission('hr.self.use') createClaim(@Body() b: unknown) {
    return this.expenses.create(parse(S.ClaimIn, b));
  }
  @Get('claims/:id') @RequirePermission('hr.self.use') claim(@Param('id', ParseUUIDPipe) id: string) {
    return this.expenses.get(id);
  }
  @Post('claims/:id/lines')
  @HttpCode(200)
  @RequirePermission('hr.self.use')
  addLine(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.expenses.addLine(id, parse(S.LineIn, b));
  }
  @Delete('claims/:id/lines/:lineId')
  @RequirePermission('hr.self.use')
  removeLine(@Param('id', ParseUUIDPipe) id: string, @Param('lineId', ParseUUIDPipe) lineId: string) {
    return this.expenses.removeLine(id, lineId);
  }
  @Post('claims/:id/submit')
  @HttpCode(200)
  @RequirePermission('hr.self.use')
  submitClaim(@Param('id', ParseUUIDPipe) id: string) {
    return this.expenses.submit(id);
  }
  @Post('claims/:id/withdraw')
  @HttpCode(200)
  @RequirePermission('hr.self.use')
  withdrawClaim(@Param('id', ParseUUIDPipe) id: string) {
    return this.expenses.withdraw(id);
  }
}

/**
 * Back Office attendance (spec §8.2 HR "/attendance", "/punch-corrections"; OD-43): shifts, rosters, holidays, manual
 * punches, biometric import, corrections (both times kept, AC-46), the attendance register and monthly summary.
 */
@Controller('admin')
export class HrAttendanceController {
  constructor(
    @Inject(AttendanceService) private readonly attendance: AttendanceService,
    @Inject(RosterService) private readonly roster: RosterService,
  ) {}

  // policy tables
  @Get('hr/shifts') @RequirePermission('hr.attendance.view', 'hr.attendance.manage') shifts() {
    return this.roster.shifts();
  }
  @Post('hr/shifts') @RequirePermission('hr.attendance.manage') createShift(@Body() b: unknown) {
    return this.roster.createShift(parse(S.ShiftIn, b));
  }
  @Patch('hr/shifts/:id')
  @RequirePermission('hr.attendance.manage')
  updateShift(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') v?: string) {
    return this.roster.updateShift(id, parse(S.ShiftIn.partial(), b), ifMatch(v));
  }
  @Get('employees/:id/shift-assignments')
  @RequirePermission('hr.attendance.view')
  assignments(@Param('id', ParseUUIDPipe) id: string) {
    return this.roster.assignments(id);
  }
  @Post('employees/:id/shift-assignments')
  @RequirePermission('hr.attendance.manage')
  assign(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.roster.assign(id, parse(S.ShiftAssignmentIn, b));
  }
  @Get('hr/holidays') @RequirePermission('hr.self.use') holidays(@Query() q: unknown) {
    return this.roster.holidays(parse(S.HolidayQuery, q));
  }
  @Post('hr/holidays') @RequirePermission('hr.attendance.manage') addHoliday(@Body() b: unknown) {
    return this.roster.addHoliday(parse(S.HolidayIn, b));
  }
  @Delete('hr/holidays/:id')
  @RequirePermission('hr.attendance.manage')
  removeHoliday(@Param('id', ParseUUIDPipe) id: string) {
    return this.roster.removeHoliday(id);
  }

  // attendance
  @Get('attendance') @RequirePermission('hr.attendance.view') days(@Query() q: unknown) {
    return this.attendance.days(parse(S.AttendanceQuery, q));
  }
  @Get('attendance/summary') @RequirePermission('hr.attendance.view') summary(@Query() q: unknown) {
    return this.attendance.summary(parse(S.SummaryQuery, q));
  }
  @Get('attendance/punches') @RequirePermission('hr.attendance.view') punches(@Query() q: unknown) {
    return this.attendance.punches(parse(S.AttendanceQuery, q));
  }
  @Post('attendance/punches') @RequirePermission('hr.attendance.manage') manual(@Body() b: unknown) {
    return this.attendance.manualPunch(parse(S.ManualPunchIn, b));
  }
  @Post('attendance/punches/import')
  @HttpCode(200)
  @RequirePermission('hr.attendance.manage')
  importPunches(@Body() b: unknown) {
    return this.attendance.importPunches(parse(S.PunchImportIn, b));
  }
  @Post('attendance/derive')
  @HttpCode(200)
  @RequirePermission('hr.attendance.manage')
  derive(@Body() b: unknown) {
    return this.attendance.derive(parse(S.DeriveIn, b));
  }
  @Get('punch-corrections') @RequirePermission('hr.attendance.view') corrections(@Query() q: unknown) {
    return this.attendance.corrections(parse(S.AttendanceQuery, q));
  }
  @Post('punch-corrections') @RequirePermission('hr.attendance.correct') correct(@Body() b: unknown) {
    return this.attendance.correct(parse(S.PunchCorrectionIn, b));
  }
}

/**
 * Payroll periods (spec §8.2 HR "/payroll-periods" with "/lock-inputs", "/export", "/import-results"; OD-12). RESTRICTED
 * (§13.1): inputs, the export and results need hr.compensation.view (Founder, HR); changes need hr.payroll.manage (HR).
 */
@Controller('admin/payroll-periods')
export class HrPayrollController {
  constructor(@Inject(PayrollService) private readonly payroll: PayrollService) {}

  @Get() @RequirePermission('hr.payroll.manage', 'hr.compensation.view') list(@Query() q: unknown) {
    return this.payroll.list(parse(S.PayrollPeriodQuery, q));
  }
  @Post() @RequirePermission('hr.payroll.manage') create(@Body() b: unknown) {
    return this.payroll.create(parse(S.PayrollPeriodIn, b));
  }
  @Get(':id') @RequirePermission('hr.compensation.view') get(@Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.get(id);
  }
  @Post(':id/lock-inputs')
  @HttpCode(200)
  @RequirePermission('hr.payroll.manage')
  lock(@Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.lockInputs(id);
  }
  @Post(':id/reopen')
  @HttpCode(200)
  @RequirePermission('hr.payroll.manage')
  reopen(@Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.reopen(id);
  }
  @Post(':id/export')
  @HttpCode(200)
  @RequirePermission('hr.compensation.view')
  export(@Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.export(id);
  }
  @Get(':id/export')
  @RequirePermission('hr.compensation.view')
  exportFile(@Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.exportFile(id);
  }
  @Post(':id/import-results')
  @HttpCode(200)
  @RequirePermission('hr.payroll.manage')
  importResults(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.payroll.importResults(id, parse(S.PayrollResultsIn, b));
  }
  @Get(':id/results')
  @RequirePermission('hr.compensation.view')
  results(@Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.results(id);
  }
}

/** ENZI Store PWA punches at a store or warehouse (spec §7.5 "/api/v1/store/*"). POSTs need an Idempotency-Key. */
@Controller('store/hr')
export class HrStoreController {
  constructor(@Inject(AttendanceService) private readonly attendance: AttendanceService) {}

  @Post('punch') @RequirePermission('hr.self.use') punch(@Body() b: unknown) {
    return this.attendance.selfPunch(parse(S.StorePunchIn, b), 'store');
  }
  @Get('me/attendance') @RequirePermission('hr.self.use') mine(@Query() q: unknown) {
    return this.attendance.mine(parse(S.SelfAttendanceQuery, q));
  }
}
