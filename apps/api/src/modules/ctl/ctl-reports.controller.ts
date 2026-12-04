import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ifMatch } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import * as S from './ctl.schemas.js';
import { DashboardService } from './dashboard.service.js';
import { KpiService } from './kpi.service.js';
import { ReportPackService } from './report-pack.service.js';

const PACK_VIEW = [
  'ctl.pack.sales.view',
  'ctl.pack.stock.view',
  'ctl.pack.supplier.view',
  'ctl.pack.pnl.view',
  'ctl.report.run',
  'ctl.schedule.manage',
];

/** CTL M4 (spec §8.2): `/dashboard/morning`, `/kpis`, `/report-schedules`, `/report-runs`. */
@Controller('admin/ctl')
export class CtlReportsController {
  constructor(
    @Inject(DashboardService) private readonly dashboard: DashboardService,
    @Inject(KpiService) private readonly kpis: KpiService,
    @Inject(ReportPackService) private readonly packs: ReportPackService,
  ) {}

  @Get('dashboard/morning') @RequirePermission('ctl.dashboard.view') morning(@Query() q: unknown) {
    return this.dashboard.morning(parse(S.MorningQuery, q));
  }

  // ---------- KPI definitions ----------
  @Get('kpis') @RequirePermission('ctl.kpi.view', 'ctl.kpi.manage') listKpis() {
    return this.kpis.list();
  }
  @Get('kpis/:code') @RequirePermission('ctl.kpi.view', 'ctl.kpi.manage') kpiVersions(
    @Param('code') code: string,
  ) {
    return this.kpis.versions(parse(S.KpiCode, code));
  }
  @Patch('kpis/:code') @RequirePermission('ctl.kpi.manage') proposeKpi(
    @Param('code') code: string,
    @Body() b: unknown,
  ) {
    return this.kpis.propose(parse(S.KpiCode, code), parse(S.KpiProposeIn, b));
  }
  @Post('kpis/:code/versions/:version/approve')
  @HttpCode(200)
  @RequirePermission('ctl.kpi.approve')
  approveKpi(@Param('code') code: string, @Param('version', ParseIntPipe) version: number) {
    return this.kpis.approve(parse(S.KpiCode, code), version);
  }

  // ---------- schedules ----------
  @Get('report-schedules') @RequirePermission('ctl.schedule.manage') schedules() {
    return this.packs.listSchedules();
  }
  @Get('report-schedules/:id') @RequirePermission('ctl.schedule.manage') schedule(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.packs.getSchedule(id);
  }
  @Post('report-schedules') @RequirePermission('ctl.schedule.manage') createSchedule(@Body() b: unknown) {
    return this.packs.createSchedule(parse(S.ScheduleIn, b));
  }
  @Patch('report-schedules/:id')
  @RequirePermission('ctl.schedule.manage')
  updateSchedule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') v?: string,
  ) {
    return this.packs.updateSchedule(id, parse(S.SchedulePatch, b), ifMatch(v));
  }

  // ---------- runs and delivery log ----------
  @Get('report-runs') @RequirePermission(...PACK_VIEW) runs(@Query() q: unknown) {
    return this.packs.listRuns(parse(S.RunListQuery, q));
  }
  @Post('report-runs') @RequirePermission('ctl.report.run') runNow(@Body() b: unknown) {
    return this.packs.runNow(parse(S.RunNowIn, b));
  }
  @Get('report-runs/:id') @RequirePermission(...PACK_VIEW) run(@Param('id', ParseUUIDPipe) id: string) {
    return this.packs.getRun(id);
  }
  @Post('report-runs/:id/resend')
  @HttpCode(200)
  @RequirePermission('ctl.report.run')
  resend(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.packs.resend(id, parse(S.ResendIn, b ?? {}));
  }
  @Get('report-runs/:id/files') @RequirePermission('ctl.pack.export') files(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.packs.runFiles(id);
  }
}
