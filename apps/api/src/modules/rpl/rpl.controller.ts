import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { AllocationPlanService } from './allocation-plan.service.js';
import { NormService } from './norm.service.js';
import { ReplenishmentRunService } from './replenishment-run.service.js';
import * as S from './rpl.schemas.js';
import { SALES_HISTORY_PORT, type SalesHistoryPort } from './sales-history.port.js';
import { SimilarItemService } from './similar-item.service.js';

/** RPL endpoints (spec §8.2): `/api/v1/admin/rpl/...`. */
@Controller('admin/rpl')
export class RplController {
  constructor(
    @Inject(NormService) private readonly norms: NormService,
    @Inject(AllocationPlanService) private readonly plans: AllocationPlanService,
    @Inject(ReplenishmentRunService) private readonly runs: ReplenishmentRunService,
    @Inject(SimilarItemService) private readonly similar: SimilarItemService,
    @Inject(SALES_HISTORY_PORT) private readonly sales: SalesHistoryPort,
  ) {}

  // ---------- stock norms ----------
  @Get('stock-norms') @RequirePermission('rpl.view') listNorms(@Query() q: unknown) {
    return this.norms.list(parse(S.NormQuery, q));
  }
  @Put('stock-norms') @RequirePermission('rpl.norm.manage') upsertNorms(@Body() b: unknown) {
    return this.norms.upsert(parse(S.NormUpsertIn, b));
  }
  @Post('stock-norms/copy') @HttpCode(200) @RequirePermission('rpl.norm.manage') copyNorms(
    @Body() b: unknown,
  ) {
    return this.norms.copy(parse(S.NormCopyIn, b));
  }
  @Delete('stock-norms/:id') @RequirePermission('rpl.norm.manage') removeNorm(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.norms.remove(id);
  }
  @Get('store-sources') @RequirePermission('rpl.view') sources() {
    return this.norms.listSources();
  }
  @Put('store-sources') @RequirePermission('rpl.norm.manage') setSource(@Body() b: unknown) {
    return this.norms.setSource(parse(S.StoreSourceIn, b));
  }

  // ---------- allocation plans ----------
  @Get('allocation-plans') @RequirePermission('rpl.view') listPlans(@Query() q: unknown) {
    return this.plans.list(parse(S.PlanListQuery, q));
  }
  @Post('allocation-plans') @RequirePermission('rpl.plan.manage') createPlan(@Body() b: unknown) {
    return this.plans.create(parse(S.PlanIn, b));
  }
  @Get('allocation-plans/:id') @RequirePermission('rpl.view') getPlan(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.plans.get(id);
  }
  @Put('allocation-plans/:id/lines') @RequirePermission('rpl.plan.manage') planLines(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.plans.replaceLines(id, parse(S.PlanContent, b));
  }
  @Post('allocation-plans/:id/approve') @HttpCode(200) @RequirePermission('rpl.plan.approve') approvePlan(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.plans.approve(id);
  }
  @Post('allocation-plans/:id/cancel') @HttpCode(200) @RequirePermission('rpl.plan.manage') cancelPlan(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.plans.cancel(id);
  }

  // ---------- replenishment runs ----------
  @Get('replenishment-runs') @RequirePermission('rpl.view') listRuns(@Query() q: unknown) {
    return this.runs.list(parse(S.RunListQuery, q));
  }
  @Post('replenishment-runs') @RequirePermission('rpl.run.manage') startRun(@Body() b: unknown) {
    return this.runs.generate(parse(S.RunIn, b));
  }
  @Get('replenishment-runs/:id') @RequirePermission('rpl.view') getRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: unknown,
  ) {
    return this.runs.get(id, parse(S.RunLineQuery, q));
  }
  @Patch('replenishment-runs/:id/lines') @RequirePermission('rpl.run.manage') editRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.runs.editLines(id, parse(S.RunLinesPatch, b));
  }
  @Post('replenishment-runs/:id/approve') @HttpCode(200) @RequirePermission('rpl.run.approve') approveRun(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.runs.approve(id);
  }
  @Post('replenishment-runs/:id/discard') @HttpCode(200) @RequirePermission('rpl.run.approve') discardRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.runs.discard(id, parse(S.DiscardIn, b ?? {}).note);
  }
  @Get('replenishment-runs/:id/summary') @RequirePermission('rpl.view') runSummary(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.runs.summary(id);
  }

  // ---------- reports, sales history, similar items ----------
  @Get('reports/below-min') @RequirePermission('rpl.view') belowMin(@Query() q: unknown) {
    return this.runs.belowMin(parse(S.BelowMinQuery, q));
  }
  @Post('sales-history') @HttpCode(200) @RequirePermission('rpl.run.manage') async importSales(
    @Body() b: unknown,
  ) {
    const v = parse(S.SalesHistoryIn, b);
    const recorded = await this.sales.record(v.rows.map((r) => ({ ...r, sourceType: v.sourceType })));
    return { recorded, ignored: v.rows.length - recorded };
  }
  @Get('similar-items') @RequirePermission('rpl.similar.view') similarItems(@Query() q: unknown) {
    return this.similar.suggest(parse(S.SimilarQuery, q));
  }
}
