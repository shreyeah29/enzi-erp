import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { BinWorkService } from './bin-work.service.js';
import { PackageService } from './package.service.js';
import { PickService } from './pick.service.js';
import { ReceiptService } from './receipt.service.js';
import { WmsReportService } from './report.service.js';
import * as S from './wms.schemas.js';

const Id = new ParseUUIDPipe();

/** Back Office WMS (spec §8.2 row WMS): receipts, putaway, pick lists, packages, manifests, reports. */
@Controller('admin/wms')
export class WmsController {
  constructor(
    @Inject(ReceiptService) private readonly receipts: ReceiptService,
    @Inject(BinWorkService) private readonly bins: BinWorkService,
    @Inject(PickService) private readonly picks: PickService,
    @Inject(PackageService) private readonly packages: PackageService,
    @Inject(WmsReportService) private readonly reports: WmsReportService,
  ) {}

  // ---------- bins (INV owns the bin master; maintained through /admin/inv/bins) ----------
  @Get('bins') @RequirePermission('wms.receipt.view') listBins(@Query() q: unknown) {
    return this.bins.bins(parse(S.BinQuery, q));
  }

  // ---------- receipts ----------
  @Get('receipts') @RequirePermission('wms.receipt.view') listReceipts(@Query() q: unknown) {
    return this.receipts.list(parse(S.ReceiptListQuery, q));
  }
  @Post('receipts') @RequirePermission('wms.receipt.create') createReceipt(@Body() b: unknown) {
    return this.receipts.create(parse(S.ReceiptIn, b));
  }
  @Get('receipts/:id') @RequirePermission('wms.receipt.view') receipt(@Param('id', Id) id: string) {
    return this.receipts.get(id);
  }
  @Post('receipts/:id/scan')
  @HttpCode(200)
  @RequirePermission('wms.receipt.scan')
  scan(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.receipts.scan(id, parse(S.ScanIn, b));
  }
  @Post('receipts/:id/complete')
  @HttpCode(200)
  @RequirePermission('wms.receipt.complete')
  complete(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.receipts.complete(id, parse(S.CompleteIn, b ?? {}));
  }
  @Post('receipts/:id/release')
  @HttpCode(200)
  @RequirePermission('wms.receipt.release')
  release(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.receipts.release(id, parse(S.ReleaseIn, b ?? {}));
  }

  // ---------- discrepancies ----------
  @Get('discrepancies') @RequirePermission('wms.receipt.view') discrepancies(@Query() q: unknown) {
    return this.receipts.discrepancies(parse(S.DiscrepancyListQuery, q));
  }
  @Get('discrepancies/:id') @RequirePermission('wms.receipt.view') discrepancy(@Param('id', Id) id: string) {
    return this.receipts.getDiscrepancy(id);
  }
  @Post('discrepancies/:id/photos')
  @HttpCode(200)
  @RequirePermission('wms.receipt.scan')
  photo(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.receipts.addPhoto(id, parse(S.AttachPhotoIn, b));
  }
  @Post('discrepancies/:id/resolve')
  @HttpCode(200)
  @RequirePermission('wms.discrepancy.resolve')
  resolve(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.receipts.resolveDiscrepancy(id, parse(S.ResolveDiscrepancyIn, b));
  }

  // ---------- putaway ----------
  @Get('putaway-tasks') @RequirePermission('wms.putaway.execute') putawayTasks(@Query() q: unknown) {
    return this.bins.tasks(parse(S.PutawayListQuery, q));
  }
  @Post('putaway-tasks/:id/assign')
  @HttpCode(200)
  @RequirePermission('wms.task.assign')
  assignPutaway(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.bins.assign(id, parse(S.AssignIn, b).userId);
  }
  @Post('putaway-tasks/:id/confirm')
  @HttpCode(200)
  @RequirePermission('wms.putaway.execute')
  confirmPutaway(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.bins.confirm(id, parse(S.PutawayConfirmIn, b));
  }

  // ---------- pick lists ----------
  @Get('pick-lists') @RequirePermission('wms.pick.view') pickLists(@Query() q: unknown) {
    return this.picks.list(parse(S.PickListQuery, q));
  }
  @Post('pick-lists') @RequirePermission('wms.pick.manage') createPickList(@Body() b: unknown) {
    return this.picks.create(parse(S.PickListIn, b));
  }
  @Get('pick-lists/:id') @RequirePermission('wms.pick.view') pickList(@Param('id', Id) id: string) {
    return this.picks.get(id);
  }
  @Post('pick-lists/:id/assign')
  @HttpCode(200)
  @RequirePermission('wms.task.assign')
  assignPick(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.picks.assign(id, parse(S.AssignIn, b).userId);
  }
  @Post('pick-lists/:id/tasks/:taskId/confirm')
  @HttpCode(200)
  @RequirePermission('wms.pick.execute')
  confirmPick(@Param('id', Id) id: string, @Param('taskId', Id) taskId: string, @Body() b: unknown) {
    return this.picks.confirm(id, taskId, parse(S.PickConfirmIn, b));
  }
  @Post('pick-lists/:id/complete')
  @HttpCode(200)
  @RequirePermission('wms.pick.manage')
  completePick(@Param('id', Id) id: string) {
    return this.picks.complete(id);
  }
  @Post('pick-lists/:id/cancel')
  @HttpCode(200)
  @RequirePermission('wms.pick.manage')
  cancelPick(@Param('id', Id) id: string) {
    return this.picks.cancel(id);
  }

  // ---------- packages and dispatch ----------
  @Get('packages') @RequirePermission('wms.pick.view') listPackages(@Query() q: unknown) {
    return this.packages.list(parse(S.PackageListQuery, q));
  }
  @Post('packages') @RequirePermission('wms.pack.execute') pack(@Body() b: unknown) {
    return this.packages.create(parse(S.PackageIn, b));
  }
  @Get('packages/:id') @RequirePermission('wms.pick.view') pkg(@Param('id', Id) id: string) {
    return this.packages.get(id);
  }
  @Post('packages/:id/label')
  @HttpCode(200)
  @RequirePermission('wms.pack.execute')
  label(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.packages.label(id, parse(S.LabelIn, b ?? {}));
  }
  @Post('packages/:id/dispatch')
  @HttpCode(200)
  @RequirePermission('wms.dispatch')
  dispatch(@Param('id', Id) id: string) {
    return this.packages.dispatch(id);
  }
  @Post('packages/:id/cancel')
  @HttpCode(200)
  @RequirePermission('wms.pack.execute')
  cancelPackage(@Param('id', Id) id: string) {
    return this.packages.cancel(id);
  }

  // ---------- manifests ----------
  @Get('manifests') @RequirePermission('wms.pick.view') manifests(@Query() q: unknown) {
    return this.packages.manifests(parse(S.ManifestQuery, q));
  }
  @Post('manifests') @RequirePermission('wms.dispatch') createManifest(@Body() b: unknown) {
    return this.packages.createManifest(parse(S.ManifestIn, b));
  }
  @Get('manifests/:id') @RequirePermission('wms.pick.view') manifest(@Param('id', Id) id: string) {
    return this.packages.manifest(id);
  }

  // ---------- reports ----------
  @Get('reports/receiving-backlog') @RequirePermission('wms.report.view') backlog(@Query() q: unknown) {
    return this.reports.receivingBacklog(parse(S.ReportQuery, q));
  }
  @Get('reports/pick-productivity') @RequirePermission('wms.report.view') productivity(@Query() q: unknown) {
    return this.reports.pickProductivity(parse(S.ReportQuery, q));
  }
  @Get('reports/dispatch-manifest') @RequirePermission('wms.report.view') dispatchReport(
    @Query() q: unknown,
  ) {
    return this.reports.dispatchManifest(parse(S.ReportQuery, q));
  }
  @Get('reports/bin-occupancy') @RequirePermission('wms.report.view') occupancy(@Query() q: unknown) {
    return this.reports.binOccupancy(parse(S.ReportQuery, q));
  }
}

/**
 * Warehouse handheld (ENZI Store PWA on Android handhelds, spec §7.5 "/api/v1/store/* (POS and handheld)", AC-23):
 * receive by scan, put away, move between bins, pick and count, all by bin. POSTs need an Idempotency-Key.
 */
@Controller('store/wms')
export class WmsHandheldController {
  constructor(
    @Inject(ReceiptService) private readonly receipts: ReceiptService,
    @Inject(BinWorkService) private readonly bins: BinWorkService,
    @Inject(PickService) private readonly picks: PickService,
  ) {}

  @Get('bins') @RequirePermission('wms.receipt.view') bin(@Query() q: unknown) {
    return this.bins.bins(parse(S.BinQuery, q));
  }
  @Get('bins/:code/contents') @RequirePermission('wms.putaway.execute') contents(
    @Param('code') code: string,
    @Query('locationId', Id) locationId: string,
  ) {
    return this.bins.binContents(locationId, code);
  }

  // receiving
  @Get('receipts') @RequirePermission('wms.receipt.view') receiptsOpen(@Query() q: unknown) {
    return this.receipts.list({ ...parse(S.ReceiptListQuery, q), status: 'open,receiving' });
  }
  @Get('receipts/:id') @RequirePermission('wms.receipt.view') receipt(@Param('id', Id) id: string) {
    return this.receipts.get(id);
  }
  @Post('receipts/:id/scan')
  @HttpCode(200)
  @RequirePermission('wms.receipt.scan')
  scan(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.receipts.scan(id, parse(S.ScanIn, b));
  }

  // putaway and bin moves
  @Get('putaway-tasks') @RequirePermission('wms.putaway.execute') tasks(@Query() q: unknown) {
    return this.bins.tasks(parse(S.PutawayListQuery, q));
  }
  @Post('putaway-tasks/:id/confirm')
  @HttpCode(200)
  @RequirePermission('wms.putaway.execute')
  putaway(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.bins.confirm(id, parse(S.PutawayConfirmIn, b));
  }
  @Post('bin-moves') @RequirePermission('wms.putaway.execute') move(@Body() b: unknown) {
    return this.bins.binMove(parse(S.BinMoveIn, b));
  }

  // picking
  @Get('pick-lists') @RequirePermission('wms.pick.view') pickLists(@Query() q: unknown) {
    return this.picks.list(parse(S.PickListQuery, q));
  }
  @Get('pick-lists/:id') @RequirePermission('wms.pick.view') pickList(@Param('id', Id) id: string) {
    return this.picks.get(id);
  }
  @Post('pick-lists/:id/tasks/:taskId/confirm')
  @HttpCode(200)
  @RequirePermission('wms.pick.execute')
  pick(@Param('id', Id) id: string, @Param('taskId', Id) taskId: string, @Body() b: unknown) {
    return this.picks.confirm(id, taskId, parse(S.PickConfirmIn, b));
  }

  // counting by bin (INV count plans)
  @Get('count-plans/:id/bins/:code') @RequirePermission('inv.count.enter') countBin(
    @Param('id', Id) id: string,
    @Param('code') code: string,
  ) {
    return this.bins.binCountLines(id, code);
  }
  @Post('count-plans/:id/bins/:code/counts')
  @HttpCode(200)
  @RequirePermission('inv.count.enter')
  count(@Param('id', Id) id: string, @Param('code') code: string, @Body() b: unknown) {
    return this.bins.countBin(id, code, parse(S.BinCountIn, b));
  }
}
