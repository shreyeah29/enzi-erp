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
import { ifMatch } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { CustomsService } from './customs.service.js';
import { DiscrepancyService } from './discrepancy.service.js';
import { LandedCostService } from './landed-cost.service.js';
import * as S from './lgx.schemas.js';
import { ShipmentService } from './shipment.service.js';

const Id = ParseUUIDPipe;

/** Back Office: Logistics (spec §8.2 LGX row; UI-11 shipment workspace, UI-23 landed cost finalisation). */
@Controller('admin/lgx')
export class LgxController {
  constructor(
    @Inject(ShipmentService) private readonly shipments: ShipmentService,
    @Inject(CustomsService) private readonly customs: CustomsService,
    @Inject(LandedCostService) private readonly landed: LandedCostService,
    @Inject(DiscrepancyService) private readonly discrepancies: DiscrepancyService,
  ) {}

  // ---------- shipments ----------
  @Get('shipments') @RequirePermission('lgx.shipment.view') list(@Query() q: unknown) {
    return this.shipments.list(parse(S.ShipmentListQuery, q));
  }
  @Post('shipments') @RequirePermission('lgx.shipment.manage') create(@Body() b: unknown) {
    return this.shipments.create(parse(S.ShipmentIn, b));
  }
  @Get('shipments/:id') @RequirePermission('lgx.shipment.view') get(@Param('id', Id) id: string) {
    return this.shipments.get(id);
  }
  @Patch('shipments/:id')
  @RequirePermission('lgx.shipment.manage')
  update(@Param('id', Id) id: string, @Body() b: unknown, @Headers('if-match') v?: string) {
    return this.shipments.update(id, parse(S.ShipmentPatch, b), ifMatch(v));
  }
  @Post('shipments/:id/lines')
  @HttpCode(200)
  @RequirePermission('lgx.shipment.manage')
  addLines(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.shipments.addLines(id, parse(S.LinesIn, b));
  }
  @Patch('shipments/:id/lines/:lineId')
  @RequirePermission('lgx.shipment.manage')
  updateLine(@Param('id', Id) id: string, @Param('lineId', Id) lineId: string, @Body() b: unknown) {
    return this.shipments.updateLine(id, lineId, parse(S.LinePatch, b));
  }
  @Delete('shipments/:id/lines/:lineId')
  @RequirePermission('lgx.shipment.manage')
  deleteLine(@Param('id', Id) id: string, @Param('lineId', Id) lineId: string) {
    return this.shipments.deleteLine(id, lineId);
  }
  @Post('shipments/:id/book')
  @HttpCode(200)
  @RequirePermission('lgx.shipment.manage')
  book(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.shipments.book(id, parse(S.BookIn, b ?? {}));
  }
  @Post('shipments/:id/depart')
  @HttpCode(200)
  @RequirePermission('lgx.shipment.manage')
  depart(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.shipments.depart(id, parse(S.DepartIn, b ?? {}));
  }
  @Post('shipments/:id/arrive')
  @HttpCode(200)
  @RequirePermission('lgx.shipment.manage')
  arrive(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.shipments.arrive(id, parse(S.ArriveIn, b ?? {}));
  }
  @Post('shipments/:id/cancel')
  @HttpCode(200)
  @RequirePermission('lgx.shipment.manage')
  cancel(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.shipments.cancel(id, parse(S.CancelIn, b).note);
  }

  // ---------- documents and tracking ----------
  @Get('shipments/:id/documents') @RequirePermission('lgx.shipment.view') documents(
    @Param('id', Id) id: string,
  ) {
    return this.shipments.documents(id);
  }
  @Post('shipments/:id/documents')
  @RequirePermission('lgx.shipment.manage')
  addDocument(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.shipments.addDocument(id, parse(S.DocumentIn, b));
  }
  @Post('shipments/:id/events')
  @RequirePermission('lgx.shipment.manage')
  addEvent(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.shipments.addEvent(id, parse(S.EventIn, b));
  }
  @Post('shipments/:id/sync-tracking')
  @HttpCode(200)
  @RequirePermission('lgx.shipment.manage')
  syncTracking(@Param('id', Id) id: string) {
    return this.shipments.syncTracking(id);
  }
  /** What WMS receives against (cleared shipments only). */
  @Get('shipments/:id/receipt-lines')
  @RequirePermission('lgx.shipment.view', 'wms.receipt.create')
  receiptLines(@Param('id', Id) id: string) {
    return this.shipments.linesForReceipt(id);
  }

  // ---------- customs ----------
  @Get('shipments/:id/customs-entry') @RequirePermission('lgx.shipment.view') customsEntry(
    @Param('id', Id) id: string,
  ) {
    return this.customs.get(id);
  }
  @Put('shipments/:id/customs-entry')
  @RequirePermission('lgx.customs.manage')
  upsertCustomsEntry(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.customs.upsert(id, parse(S.CustomsEntryIn, b));
  }
  @Post('shipments/:id/clear-customs')
  @HttpCode(200)
  @RequirePermission('lgx.customs.clear')
  clear(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.customs.clear(id, parse(S.ClearIn, b ?? {}));
  }

  // ---------- charges and landed cost ----------
  @Get('shipments/:id/landed-cost') @RequirePermission('lgx.shipment.view') landedCost(
    @Param('id', Id) id: string,
  ) {
    return this.landed.view(id);
  }
  @Post('shipments/:id/charges')
  @RequirePermission('lgx.charge.manage')
  addCharge(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.landed.addCharge(id, parse(S.ChargeIn, b));
  }
  @Patch('charges/:chargeId')
  @RequirePermission('lgx.charge.manage')
  updateCharge(@Param('chargeId', Id) chargeId: string, @Body() b: unknown) {
    return this.landed.updateCharge(chargeId, parse(S.ChargePatch, b));
  }
  @Post('charges/:chargeId/waive')
  @HttpCode(200)
  @RequirePermission('lgx.charge.waive')
  waiveCharge(@Param('chargeId', Id) chargeId: string, @Body() b: unknown) {
    return this.landed.waiveCharge(chargeId, parse(S.WaiveIn, b).note);
  }
  @Post('shipments/:id/finalise-landed-cost')
  @HttpCode(200)
  @RequirePermission('lgx.landed_cost.finalise')
  finalise(@Param('id', Id) id: string) {
    return this.landed.finalise(id);
  }

  // ---------- discrepancies and carrier claims ----------
  @Get('discrepancies') @RequirePermission('lgx.shipment.view') discrepancyList(@Query() q: unknown) {
    return this.discrepancies.list(parse(S.DiscrepancyListQuery, q));
  }
  @Post('shipments/:id/discrepancies')
  @RequirePermission('lgx.discrepancy.manage')
  createDiscrepancy(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.discrepancies.create(id, parse(S.DiscrepancyIn, b));
  }
  @Get('discrepancies/:id') @RequirePermission('lgx.shipment.view') discrepancy(@Param('id', Id) id: string) {
    return this.discrepancies.get(id);
  }
  @Post('discrepancies/:id/photos')
  @HttpCode(200)
  @RequirePermission('lgx.discrepancy.manage')
  photo(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.discrepancies.addPhoto(id, parse(S.PhotoIn, b));
  }
  @Post('discrepancies/:id/claim')
  @HttpCode(200)
  @RequirePermission('lgx.discrepancy.manage')
  claim(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.discrepancies.claim(id, parse(S.ClaimIn, b));
  }
  @Post('discrepancies/:id/settle')
  @HttpCode(200)
  @RequirePermission('lgx.discrepancy.manage')
  settle(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.discrepancies.settle(id, parse(S.SettleIn, b));
  }
  @Post('discrepancies/:id/write-off')
  @HttpCode(200)
  @RequirePermission('lgx.discrepancy.write_off')
  writeOff(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.discrepancies.writeOff(id, parse(S.ResolveIn, b).note);
  }
  @Post('discrepancies/:id/supplier-credit')
  @HttpCode(200)
  @RequirePermission('lgx.discrepancy.manage')
  supplierCredit(@Param('id', Id) id: string, @Body() b: unknown) {
    return this.discrepancies.supplierCredit(id, parse(S.ResolveIn, b).note);
  }
}
