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
  Query,
} from '@nestjs/common';
import { ifMatch } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { DelayService } from './delay.service.js';
import { MaterialSupplyService } from './material-supply.service.js';
import * as S from './prd.schemas.js';
import { ProductionService } from './production.service.js';

/** Back Office: Production (spec §8.2 PRD row). */
@Controller('admin/prd')
export class PrdAdminController {
  constructor(
    @Inject(ProductionService) private readonly production: ProductionService,
    @Inject(DelayService) private readonly delays: DelayService,
    @Inject(MaterialSupplyService) private readonly supply: MaterialSupplyService,
  ) {}

  // milestone templates
  @Get('milestone-templates') @RequirePermission('prd.view') templates(@Query() q: unknown) {
    return this.production.templates(parse(S.TemplateQuery, q));
  }
  @Post('milestone-templates') @RequirePermission('prd.template.manage') createTemplate(@Body() b: unknown) {
    return this.production.createTemplate(parse(S.TemplateIn, b));
  }
  @Patch('milestone-templates/:id')
  @RequirePermission('prd.template.manage')
  updateTemplate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') v?: string,
  ) {
    return this.production.updateTemplate(id, parse(S.TemplatePatch, b), ifMatch(v));
  }

  // status board and per-PO tracking
  @Get('orders') @RequirePermission('prd.view') board(@Query() q: unknown) {
    return this.production.board(parse(S.OrderListQuery, q));
  }
  @Get('purchase-orders/:poId') @RequirePermission('prd.view') detail(
    @Param('poId', ParseUUIDPipe) poId: string,
  ) {
    return this.production.detail(poId);
  }
  @Get('purchase-orders/:poId/milestones') @RequirePermission('prd.view') milestones(
    @Param('poId', ParseUUIDPipe) poId: string,
  ) {
    return this.production.milestonesForUser(poId);
  }
  @Post('purchase-orders/:poId/progress-updates')
  @RequirePermission('prd.progress.update')
  progress(@Param('poId', ParseUUIDPipe) poId: string, @Body() b: unknown) {
    return this.production.addProgress(poId, parse(S.ProgressIn, b), 'back_office');
  }
  @Get('progress-updates') @RequirePermission('prd.view') listProgress(@Query() q: unknown) {
    return this.production.listProgress(parse(S.ProgressQuery, q));
  }

  // delays and penalties
  @Get('delays') @RequirePermission('prd.view') delayList(@Query() q: unknown) {
    return this.delays.list(parse(S.DelayListQuery, q));
  }
  @Get('delays/:id') @RequirePermission('prd.view') delay(@Param('id', ParseUUIDPipe) id: string) {
    return this.delays.get(id);
  }
  @Post('delays/:id/reason')
  @HttpCode(200)
  @RequirePermission('prd.delay.manage')
  reason(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.delays.setReason(id, parse(S.DelayReasonIn, b));
  }
  @Post('delays/:id/confirm-penalty')
  @HttpCode(200)
  @RequirePermission('prd.penalty.confirm')
  confirm(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.delays.confirmPenalty(id, parse(S.PenaltyConfirmIn, b ?? {}).note);
  }
  @Post('delays/:id/waive')
  @HttpCode(200)
  @RequirePermission('prd.penalty.confirm')
  waive(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.delays.waivePenalty(id, parse(S.PenaltyDecisionIn, b).note);
  }
  @Post('delays/:id/close')
  @HttpCode(200)
  @RequirePermission('prd.delay.manage')
  close(@Param('id', ParseUUIDPipe) id: string) {
    return this.delays.close(id);
  }

  // material supply
  @Get('material-issues') @RequirePermission('prd.view') issues(@Query() q: unknown) {
    return this.supply.listIssues(parse(S.MaterialIssueQuery, q));
  }
  @Post('material-issues') @RequirePermission('prd.material.manage') createIssue(@Body() b: unknown) {
    return this.supply.createIssue(parse(S.MaterialIssueIn, b));
  }
  @Get('material-issues/:id') @RequirePermission('prd.view') issue(@Param('id', ParseUUIDPipe) id: string) {
    return this.supply.get(id);
  }
  @Post('material-issues/:id/issue')
  @HttpCode(200)
  @RequirePermission('prd.material.manage')
  doIssue(@Param('id', ParseUUIDPipe) id: string) {
    return this.supply.issue(id);
  }
  @Post('material-issues/:id/cancel')
  @HttpCode(200)
  @RequirePermission('prd.material.manage')
  cancelIssue(@Param('id', ParseUUIDPipe) id: string) {
    return this.supply.cancel(id);
  }
  @Get('material-consumptions') @RequirePermission('prd.view') consumptions(@Query() q: unknown) {
    return this.supply.listConsumption(parse(S.ConsumptionQuery, q));
  }
  @Post('material-consumptions')
  @RequirePermission('prd.material.manage')
  consume(@Body() b: unknown) {
    return this.supply.recordConsumption(parse(S.ConsumptionIn, b));
  }

  // reports (§4.6 (e))
  @Get('reports/late-orders') @RequirePermission('prd.view') late() {
    return this.delays.list(parse(S.DelayListQuery, { status: 'open' }));
  }
  @Get('reports/penalties-by-supplier') @RequirePermission('prd.view') penalties() {
    return this.delays.penaltiesBySupplier();
  }
  @Get('reports/factory-material-balances') @RequirePermission('prd.view') balances(@Query() q: unknown) {
    return this.supply.balances(parse(S.ConsumptionQuery, q));
  }
}

/**
 * ENZI Field: production updates from factory visits (spec §12 "ENZI Field: Production updates"). POSTs need an
 * Idempotency-Key header (platform interceptor), so a retried upload over a poor connection is applied once.
 */
@Controller('field/prd')
export class PrdFieldController {
  constructor(
    @Inject(ProductionService) private readonly production: ProductionService,
    @Inject(FilesService) private readonly files: FilesService,
  ) {}

  @Get('orders') @RequirePermission('prd.progress.update') orders() {
    return this.production.board(parse(S.OrderListQuery, { status: 'planned,in_production' }));
  }
  @Get('orders/:poId') @RequirePermission('prd.progress.update') detail(
    @Param('poId', ParseUUIDPipe) poId: string,
  ) {
    return this.production.detail(poId);
  }
  @Post('orders/:poId/updates')
  @RequirePermission('prd.progress.update')
  progress(@Param('poId', ParseUUIDPipe) poId: string, @Body() b: unknown) {
    return this.production.addProgress(poId, parse(S.ProgressIn, b), 'field');
  }
  /** Upload intent for a factory report or photo; PUT the bytes to `uploadUrl`, then confirm. */
  @Post('files') @RequirePermission('prd.progress.update') upload(@Body() b: unknown) {
    const v = parse(S.FieldUploadIn, b);
    return this.files.createUpload({
      ...v,
      retentionClass: v.mimeType.startsWith('image/') ? 'photo_2y' : 'general',
    });
  }
  @Post('files/:id/confirm')
  @HttpCode(200)
  @RequirePermission('prd.progress.update')
  confirm(@Param('id', ParseUUIDPipe) id: string) {
    return this.files.confirm(id);
  }
}
