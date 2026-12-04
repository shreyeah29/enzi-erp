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
import { AdjustmentService } from './adjustment.service.js';
import { CountService } from './count.service.js';
import * as S from './inv.schemas.js';
import { StockService } from './stock.service.js';
import { TransferService } from './transfer.service.js';

@Controller('admin/inv')
export class InvController {
  constructor(
    @Inject(StockService) private readonly stock: StockService,
    @Inject(TransferService) private readonly transfers: TransferService,
    @Inject(CountService) private readonly counts: CountService,
    @Inject(AdjustmentService) private readonly adjustments: AdjustmentService,
  ) {}

  // ---------- stock ----------
  @Get('stock') @RequirePermission('inv.stock.view') balances(@Query() q: unknown) {
    return this.stock.balances(parse(S.StockQuery, q));
  }
  @Get('stock/group-enquiry') @RequirePermission('inv.stock.group_enquiry') groupEnquiry(
    @Query() q: unknown,
  ) {
    return this.stock.groupEnquiry(parse(S.GroupEnquiryQuery, q));
  }
  @Get('availability/online') @RequirePermission('inv.stock.view') async online(@Query() q: unknown) {
    return this.stock.availableToSell(parse(S.OnlineAvailabilityQuery, q).skus);
  }
  @Post('stock/status-change') @RequirePermission('inv.stock.status_change') statusChange(
    @Body() b: unknown,
  ) {
    return this.stock.statusChangeRequest(parse(S.StatusChangeIn, b));
  }
  @Get('movements') @RequirePermission('inv.stock.view') movements(@Query() q: unknown) {
    return this.stock.movements(parse(S.MovementQuery, q));
  }
  @Get('item-costs') @RequirePermission('inv.valuation.view') itemCosts(@Query() q: unknown) {
    return this.stock.itemCosts(parse(S.ItemCostQuery, q).legalEntityId);
  }

  // ---------- bins ----------
  @Get('bins') @RequirePermission('inv.stock.view') bins(
    @Query('locationId', ParseUUIDPipe) locationId: string,
  ) {
    return this.stock.listBins(locationId);
  }
  @Post('bins') @RequirePermission('inv.bin.manage') createBin(@Body() b: unknown) {
    return this.stock.createBin(parse(S.BinIn, b));
  }
  @Patch('bins/:id') @RequirePermission('inv.bin.manage') updateBin(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') v?: string,
  ) {
    return this.stock.updateBin(id, parse(S.BinPatch, b), ifMatch(v));
  }

  // ---------- availability rules ----------
  @Get('availability-rules') @RequirePermission('inv.stock.view') rules() {
    return this.stock.availabilityRules();
  }
  @Post('availability-rules') @RequirePermission('inv.availability.manage') createRule(@Body() b: unknown) {
    return this.stock.createAvailabilityRule(parse(S.AvailabilityRuleIn, b));
  }

  // ---------- transfers ----------
  @Get('transfers') @RequirePermission('inv.transfer.view') listTransfers(@Query() q: unknown) {
    return this.transfers.list(parse(S.TransferListQuery, q));
  }
  @Post('transfers') @RequirePermission('inv.transfer.create') createTransfer(@Body() b: unknown) {
    return this.transfers.create(parse(S.TransferIn, b));
  }
  @Get('transfers/:id') @RequirePermission('inv.transfer.view') getTransfer(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.transfers.get(id);
  }
  @Post('transfers/:id/approve')
  @HttpCode(200)
  @RequirePermission('inv.transfer.approve')
  approveTransfer(@Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.approve(id);
  }
  @Post('transfers/:id/cancel')
  @HttpCode(200)
  @RequirePermission('inv.transfer.approve')
  cancelTransfer(@Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.cancel(id);
  }
  @Post('transfers/:id/pick')
  @HttpCode(200)
  @RequirePermission('inv.transfer.dispatch')
  pick(@Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.pick(id);
  }
  @Post('transfers/:id/dispatch')
  @HttpCode(200)
  @RequirePermission('inv.transfer.dispatch')
  dispatch(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.transfers.dispatch(id, parse(S.DispatchIn, b ?? {}));
  }
  @Post('transfers/:id/receive')
  @HttpCode(200)
  @RequirePermission('inv.transfer.receive')
  receive(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.transfers.receive(id, parse(S.ReceiveIn, b));
  }
  @Post('transfers/:id/resolve-variance')
  @HttpCode(200)
  @RequirePermission('inv.transfer.resolve')
  resolveVariance(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.transfers.resolveVariance(id, parse(S.ResolveVarianceIn, b));
  }
  @Post('transfers/:id/close')
  @HttpCode(200)
  @RequirePermission('inv.transfer.receive')
  closeTransfer(@Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.close(id);
  }

  // ---------- counts ----------
  @Get('count-plans') @RequirePermission('inv.count.view') listCounts(@Query() q: unknown) {
    return this.counts.list(parse(S.CountListQuery, q));
  }
  @Post('count-plans') @RequirePermission('inv.count.plan') createCount(@Body() b: unknown) {
    return this.counts.create(parse(S.CountPlanIn, b));
  }
  @Get('count-plans/:id') @RequirePermission('inv.count.view') getCount(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.counts.get(id);
  }
  @Get('count-plans/:id/lines') @RequirePermission('inv.count.view') countLines(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.counts.lines(id);
  }
  @Put('count-plans/:id/lines') @RequirePermission('inv.count.enter') enterCounts(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.counts.enterCounts(id, parse(S.CountEntryIn, b));
  }
  @Post('count-plans/:id/start')
  @HttpCode(200)
  @RequirePermission('inv.count.plan')
  startCount(@Param('id', ParseUUIDPipe) id: string) {
    return this.counts.start(id);
  }
  @Post('count-plans/:id/submit-counts')
  @HttpCode(200)
  @RequirePermission('inv.count.enter')
  submitCounts(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.counts.submitCounts(id, parse(S.SubmitCountsIn, b ?? {}));
  }
  @Post('count-plans/:id/request-recount')
  @HttpCode(200)
  @RequirePermission('inv.count.review')
  recount(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.counts.requestRecount(id, parse(S.RecountIn, b));
  }
  @Post('count-plans/:id/review')
  @HttpCode(200)
  @RequirePermission('inv.count.review')
  reviewCount(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.counts.review(id, parse(S.ReviewIn, b ?? {}));
  }
  @Post('count-plans/:id/post')
  @HttpCode(200)
  @RequirePermission('inv.count.post')
  postCount(@Param('id', ParseUUIDPipe) id: string) {
    return this.counts.post(id);
  }
  @Post('count-plans/:id/cancel')
  @HttpCode(200)
  @RequirePermission('inv.count.plan')
  cancelCount(@Param('id', ParseUUIDPipe) id: string) {
    return this.counts.cancel(id);
  }

  // ---------- adjustments ----------
  @Get('adjustments') @RequirePermission('inv.adjustment.view') listAdjustments(@Query() q: unknown) {
    return this.adjustments.list(parse(S.AdjustmentListQuery, q));
  }
  @Post('adjustments') @RequirePermission('inv.adjustment.request') requestAdjustment(@Body() b: unknown) {
    return this.adjustments.request(parse(S.AdjustmentIn, b));
  }
  @Get('adjustments/:id') @RequirePermission('inv.adjustment.view') getAdjustment(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.adjustments.get(id);
  }
  @Post('adjustments/:id/approve')
  @HttpCode(200)
  @RequirePermission('inv.adjustment.approve')
  approveAdjustment(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.adjustments.approve(id, parse(S.DecisionIn, b ?? {}).comment);
  }
  @Post('adjustments/:id/reject')
  @HttpCode(200)
  @RequirePermission('inv.adjustment.approve')
  rejectAdjustment(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.adjustments.reject(id, parse(S.RejectIn, b).comment);
  }
  @Post('adjustments/:id/post')
  @HttpCode(200)
  @RequirePermission('inv.adjustment.approve')
  postAdjustment(@Param('id', ParseUUIDPipe) id: string) {
    return this.adjustments.post(id);
  }
}
