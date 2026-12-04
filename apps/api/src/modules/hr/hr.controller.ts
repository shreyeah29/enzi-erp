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
import { EmployeeService } from './employee.service.js';
import { ExpenseService } from './expense.service.js';
import * as S from './hr.schemas.js';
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
  ) {}

  @Get() @RequirePermission('hr.self.use') profile() {
    return this.employees.myProfile();
  }
  @Get('team') @RequirePermission('hr.self.use') team() {
    return this.employees.myTeam();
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
