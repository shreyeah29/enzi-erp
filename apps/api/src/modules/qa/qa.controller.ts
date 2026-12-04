import {
  Body,
  Controller,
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
import { ifMatch } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { InspectionService } from './inspection.service.js';
import * as S from './qa.schemas.js';
import { QaReportService } from './report.service.js';
import { QaSetupService } from './setup.service.js';

/** Back Office QA (spec §8.2 "QA": /sampling-plans, /defect-types, /inspections and their actions). */
@Controller('admin/qa')
export class QaController {
  constructor(
    @Inject(QaSetupService) private readonly setup: QaSetupService,
    @Inject(InspectionService) private readonly inspections: InspectionService,
    @Inject(QaReportService) private readonly reports: QaReportService,
  ) {}

  // ---------- sampling plans ----------
  @Get('sampling-plans') @RequirePermission('qa.setup.view') plans() {
    return this.setup.listPlans();
  }
  @Post('sampling-plans') @RequirePermission('qa.setup.manage') createPlan(@Body() b: unknown) {
    return this.setup.createPlan(parse(S.SamplingPlanIn, b));
  }
  @Get('sampling-plans/:id') @RequirePermission('qa.setup.view') plan(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.setup.getPlan(id);
  }
  @Patch('sampling-plans/:id')
  @RequirePermission('qa.setup.manage')
  updatePlan(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') m?: string) {
    return this.setup.updatePlan(id, parse(S.SamplingPlanPatch, b), ifMatch(m));
  }
  /** AC-11: sample size and accept / reject numbers of a plan for a lot quantity. */
  @Get('sampling-plans/:id/lookup')
  @RequirePermission('qa.setup.view')
  lookup(@Param('id', ParseUUIDPipe) id: string, @Query() q: unknown) {
    return this.setup.lotPlan(id, parse(S.LookupQuery, q).lotQty);
  }

  // ---------- defect catalogue ----------
  @Get('defect-types') @RequirePermission('qa.setup.view') defectTypes(@Query('all') all?: string) {
    return this.setup.listDefectTypes(all === 'true');
  }
  @Post('defect-types') @RequirePermission('qa.setup.manage') createDefectType(@Body() b: unknown) {
    return this.setup.createDefectType(parse(S.DefectTypeIn, b));
  }
  @Patch('defect-types/:id')
  @RequirePermission('qa.setup.manage')
  updateDefectType(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') m?: string,
  ) {
    return this.setup.updateDefectType(id, parse(S.DefectTypePatch, b), ifMatch(m));
  }

  // ---------- inspections ----------
  @Get('inspections') @RequirePermission('qa.inspection.view', 'qa.inspection.perform') list(
    @Query() q: unknown,
  ) {
    return this.inspections.list(parse(S.ListQuery, q));
  }
  @Post('inspections') @RequirePermission('qa.inspection.perform') create(@Body() b: unknown) {
    return this.inspections.create(parse(S.InspectionIn, b));
  }
  @Get('inspections/:id')
  @RequirePermission('qa.inspection.view', 'qa.inspection.perform')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.inspections.get(id);
  }
  @Post('inspections/:id/start')
  @HttpCode(200)
  @RequirePermission('qa.inspection.perform')
  start(@Param('id', ParseUUIDPipe) id: string) {
    return this.inspections.start(id);
  }
  @Put('inspections/:id/defects')
  @RequirePermission('qa.inspection.perform')
  defects(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.setDefects(id, parse(S.DefectsIn, b));
  }
  @Put('inspections/:id/measurements')
  @RequirePermission('qa.inspection.perform')
  measurements(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.setMeasurements(id, parse(S.MeasurementsIn, b));
  }
  @Post('inspections/:id/photos')
  @RequirePermission('qa.inspection.perform')
  photo(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.addPhoto(id, parse(S.PhotoIn, b));
  }
  @Post('inspections/:id/submit')
  @HttpCode(200)
  @RequirePermission('qa.inspection.perform')
  submit(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.submit(id, parse(S.SubmitIn, b ?? {}));
  }
  @Post('inspections/:id/override-result')
  @HttpCode(200)
  @RequirePermission('qa.inspection.override')
  override(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.overrideResult(id, parse(S.OverrideIn, b));
  }
  @Post('inspections/:id/release')
  @HttpCode(200)
  @RequirePermission('qa.release')
  release(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.release(id, parse(S.ReleaseIn, b ?? {}));
  }
  @Post('inspections/:id/dispose')
  @HttpCode(200)
  @RequirePermission('qa.disposition.decide')
  dispose(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.dispose(id, parse(S.DisposeIn, b));
  }
  @Post('inspections/:id/re-inspect')
  @RequirePermission('qa.inspection.reinspect')
  reInspect(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.reInspect(id, parse(S.ReInspectIn, b ?? {}));
  }
  @Post('inspections/:id/cancel')
  @HttpCode(200)
  @RequirePermission('qa.inspection.assign')
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.cancel(id, parse(S.CancelIn, b));
  }

  // ---------- reports (§4.5(e)) ----------
  @Get('reports/inspection-log') @RequirePermission('qa.inspection.view') log(@Query() q: unknown) {
    return this.inspections.list(parse(S.ListQuery, q));
  }
  @Get('reports/pass-rate') @RequirePermission('qa.inspection.view') passRate(@Query() q: unknown) {
    return this.reports.passRate(parse(S.ReportQuery, q));
  }
  @Get('reports/defect-pareto') @RequirePermission('qa.inspection.view') pareto(@Query() q: unknown) {
    return this.reports.defectPareto(parse(S.ReportQuery, q));
  }
  @Get('reports/open-failures') @RequirePermission('qa.inspection.view') openFailures() {
    return this.reports.openFailures();
  }
  @Get('reports/re-inspection-backlog') @RequirePermission('qa.inspection.view') backlog() {
    return this.reports.reInspectionBacklog();
  }
  @Get('reports/inspector-utilisation') @RequirePermission('qa.inspection.view') utilisation(
    @Query() q: unknown,
  ) {
    return this.reports.inspectorUtilisation(parse(S.ReportQuery, q));
  }
}

/**
 * ENZI Field inspection capture (spec §4.5(b) "Field capture"): checklist, defect tally, measurement grid and photos.
 * Drafts live offline on the device; the app sends them when online. POSTs need an Idempotency-Key (platform
 * interceptor). Inspectors only touch inspections assigned to them.
 */
@Controller('field/qa')
export class QaFieldController {
  constructor(
    @Inject(QaSetupService) private readonly setup: QaSetupService,
    @Inject(InspectionService) private readonly inspections: InspectionService,
  ) {}

  @Get('defect-types') @RequirePermission('qa.inspection.perform') defectTypes() {
    return this.setup.listDefectTypes();
  }
  @Get('inspections') @RequirePermission('qa.inspection.perform') mine(@Query() q: unknown) {
    return this.inspections.list(parse(S.ListQuery, q), { mineOnly: true });
  }
  @Post('inspections') @RequirePermission('qa.inspection.perform') create(@Body() b: unknown) {
    const v = parse(S.InspectionIn, b);
    return this.inspections.create({ ...v, inspectorUserId: undefined });
  }
  @Get('inspections/:id')
  @RequirePermission('qa.inspection.perform')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.inspections.get(id);
  }
  @Get('inspections/:id/measurement-spec')
  @RequirePermission('qa.inspection.perform')
  measurementSpec(@Param('id', ParseUUIDPipe) id: string) {
    return this.inspections.measurementSpec(id);
  }
  @Post('inspections/:id/start')
  @HttpCode(200)
  @RequirePermission('qa.inspection.perform')
  start(@Param('id', ParseUUIDPipe) id: string) {
    return this.inspections.start(id, true);
  }
  @Post('inspections/:id/defects')
  @HttpCode(200)
  @RequirePermission('qa.inspection.perform')
  defects(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.setDefects(id, parse(S.DefectsIn, b), true);
  }
  @Post('inspections/:id/measurements')
  @HttpCode(200)
  @RequirePermission('qa.inspection.perform')
  measurements(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.setMeasurements(id, parse(S.MeasurementsIn, b), true);
  }
  @Post('inspections/:id/photos')
  @RequirePermission('qa.inspection.perform')
  photo(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.addPhoto(id, parse(S.PhotoIn, b), true);
  }
  @Post('inspections/:id/submit')
  @HttpCode(200)
  @RequirePermission('qa.inspection.perform')
  submit(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.inspections.submit(id, parse(S.SubmitIn, b ?? {}), true);
  }
}
