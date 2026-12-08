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
import { ContractService } from './contract.service.js';
import { PoService } from './po.service.js';
import * as S from './src.schemas.js';
import { SupplierService } from './supplier.service.js';

const SupplierQuery = z.object({
  search: z.string().max(60).optional(),
  status: z.string().optional(),
  type: z.string().optional(),
});
const VerifyIn = z.object({ comment: z.string().max(2000).optional() });
const DateRange = z.object({ from: z.iso.date().optional(), to: z.iso.date().optional() });
const AsOf = z.object({ asOf: z.iso.date().optional() });

/** SRC endpoints (spec §8.2), Back Office under /api/v1/admin/src. */
@Controller('admin/src')
export class SrcController {
  constructor(
    @Inject(SupplierService) private readonly suppliers: SupplierService,
    @Inject(ContractService) private readonly contracts: ContractService,
    @Inject(PoService) private readonly pos: PoService,
  ) {}

  // ---------- payment terms ----------
  @Get('payment-terms') @RequirePermission('src.supplier.view') terms() {
    return this.suppliers.listPaymentTerms();
  }
  @Get('payment-terms/:id') @RequirePermission('src.supplier.view') term(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.suppliers.paymentTerm(id);
  }
  @Post('payment-terms') @RequirePermission('src.supplier.manage') createTerm(@Body() b: unknown) {
    return this.suppliers.createPaymentTerm(parse(S.PaymentTermIn, b));
  }

  // ---------- suppliers ----------
  @Get('suppliers') @RequirePermission('src.supplier.view') listSuppliers(@Query() q: unknown) {
    return this.suppliers.list(parse(SupplierQuery, q));
  }
  @Post('suppliers') @RequirePermission('src.supplier.manage') createSupplier(@Body() b: unknown) {
    return this.suppliers.create(parse(S.SupplierIn, b));
  }
  /** Cut-over capture of suppliers already trading with ENZI, flagged `legacy_capture` [ASM OD-46]. */
  @Post('suppliers/legacy-capture')
  @RequirePermission('src.po.legacy_capture')
  createLegacySupplier(@Body() b: unknown) {
    return this.suppliers.create(parse(S.SupplierIn, b), { legacyCapture: true });
  }
  @Get('suppliers/:id') @RequirePermission('src.supplier.view') supplier(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.suppliers.get(id);
  }
  @Patch('suppliers/:id')
  @RequirePermission('src.supplier.manage')
  updateSupplier(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') m?: string,
  ) {
    return this.suppliers.update(id, parse(S.SupplierPatch, b), ifMatch(m));
  }
  @Post('suppliers/:id/sites')
  @RequirePermission('src.supplier.manage')
  addSite(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.suppliers.addSite(id, parse(S.SiteIn, b));
  }
  @Post('suppliers/:id/contacts')
  @RequirePermission('src.supplier.manage')
  addContact(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.suppliers.addContact(id, parse(S.ContactIn, b));
  }
  @Post('suppliers/:id/sourcing-models')
  @RequirePermission('src.supplier.manage')
  sourcingModel(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.suppliers.setSourcingModel(id, parse(S.SourcingModelIn, b));
  }

  // ---------- bank details ----------
  @Get('suppliers/:id/bank-account')
  @RequirePermission('src.supplier.view')
  bank(@Param('id', ParseUUIDPipe) id: string, @Query('reveal') reveal?: string) {
    return reveal === 'true' ? this.suppliers.revealBankAccount(id) : this.suppliers.bankAccount(id);
  }
  @Put('suppliers/:id/bank-account')
  @RequirePermission('src.supplier.bank.manage')
  setBank(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.suppliers.requestBankChange(id, parse(S.BankAccountIn, b));
  }
  @Post('suppliers/:id/bank-account/verify')
  @HttpCode(200)
  @RequirePermission('src.supplier.bank.verify')
  verifyBank(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.suppliers.verifyBankChange(id, parse(VerifyIn, b ?? {}).comment);
  }

  // ---------- contracts ----------
  @Get('contracts') @RequirePermission('src.supplier.view') listContracts(@Query() q: unknown) {
    return this.contracts.list(parse(S.ContractListQuery, q));
  }
  @Post('contracts') @RequirePermission('src.supplier.manage') createContract(@Body() b: unknown) {
    return this.contracts.create(parse(S.ContractIn, b));
  }
  @Get('contracts/:id') @RequirePermission('src.supplier.view') contract(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.contracts.get(id);
  }
  @Patch('contracts/:id')
  @RequirePermission('src.supplier.manage')
  updateContract(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') m?: string,
  ) {
    return this.contracts.update(id, parse(S.ContractPatch, b), ifMatch(m));
  }
  @Post('contracts/:id/activate')
  @HttpCode(200)
  @RequirePermission('src.supplier.manage')
  activate(@Param('id', ParseUUIDPipe) id: string) {
    return this.contracts.transition(id, 'activate');
  }
  @Post('contracts/:id/terminate')
  @HttpCode(200)
  @RequirePermission('src.supplier.manage')
  terminate(@Param('id', ParseUUIDPipe) id: string) {
    return this.contracts.transition(id, 'terminate');
  }

  // ---------- reports (static paths before :id) ----------
  @Get('reports/open-po-by-week') @RequirePermission('src.report.view') openByWeek() {
    return this.pos.reportOpenByWeek();
  }
  @Get('reports/late-pos') @RequirePermission('src.report.view') late(@Query() q: unknown) {
    return this.pos.reportLate(parse(AsOf, q).asOf);
  }
  @Get('reports/price-changes') @RequirePermission('src.report.view') priceLog(@Query() q: unknown) {
    return this.pos.reportPriceChanges(parse(DateRange, q));
  }
  @Get('reports/contracts-expiring') @RequirePermission('src.report.view') expiring(
    @Query('days') days?: string,
  ) {
    return this.contracts.list({ status: 'active', expiringWithinDays: days ? Number(days) : 60 });
  }

  // ---------- purchase orders ----------
  @Get('purchase-orders') @RequirePermission('src.po.view') listPos(@Query() q: unknown) {
    return this.pos.list(parse(S.PoListQuery, q));
  }
  @Post('purchase-orders') @RequirePermission('src.po.create') createPo(@Body() b: unknown) {
    return this.pos.create(parse(S.PoIn, b));
  }
  @Post('purchase-orders/legacy-capture')
  @RequirePermission('src.po.legacy_capture')
  legacy(@Body() b: unknown) {
    return this.pos.captureLegacy(parse(S.LegacyPoIn, b));
  }
  @Get('purchase-orders/:id') @RequirePermission('src.po.view') po(@Param('id', ParseUUIDPipe) id: string) {
    return this.pos.getForUser(id);
  }
  @Patch('purchase-orders/:id')
  @RequirePermission('src.po.create')
  updatePo(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') m?: string) {
    return this.pos.update(id, parse(S.PoPatch, b), ifMatch(m));
  }
  @Get('purchase-orders/:id/lines')
  @RequirePermission('src.po.view')
  async lines(@Param('id', ParseUUIDPipe) id: string) {
    return (await this.pos.getForUser(id)).lines;
  }
  @Post('purchase-orders/:id/lines')
  @RequirePermission('src.po.create')
  addLines(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.pos.addLines(id, parse(S.LinesIn, b));
  }
  @Patch('purchase-orders/:id/lines/:lineId')
  @RequirePermission('src.po.create', 'src.po.price.change')
  updateLine(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() b: unknown,
  ) {
    return this.pos.updateLine(id, lineId, parse(S.LinePatch, b));
  }
  @Delete('purchase-orders/:id/lines/:lineId')
  @RequirePermission('src.po.create')
  deleteLine(@Param('id', ParseUUIDPipe) id: string, @Param('lineId', ParseUUIDPipe) lineId: string) {
    return this.pos.deleteLine(id, lineId);
  }
  @Get('purchase-orders/:id/revisions')
  @RequirePermission('src.po.view')
  async revisions(@Param('id', ParseUUIDPipe) id: string) {
    return (await this.pos.getForUser(id)).revisions;
  }
  @Get('purchase-orders/:id/pdf') @RequirePermission('src.po.view') pdf(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.pos.document(id);
  }
  @Post('purchase-orders/:id/submit')
  @HttpCode(200)
  @RequirePermission('src.po.submit')
  submit(@Param('id', ParseUUIDPipe) id: string) {
    return this.pos.submit(id);
  }
  @Post('purchase-orders/:id/issue')
  @HttpCode(200)
  @RequirePermission('src.po.submit')
  issue(@Param('id', ParseUUIDPipe) id: string) {
    return this.pos.issue(id);
  }
  @Post('purchase-orders/:id/amend')
  @HttpCode(200)
  @RequirePermission('src.po.submit')
  amend(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.pos.amend(id, parse(S.AmendIn, b));
  }
  @Post('purchase-orders/:id/change-price')
  @HttpCode(200)
  @RequirePermission('src.po.price.change')
  changePrice(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.pos.changePrice(id, parse(S.PriceChangeIn, b));
  }
  @Post('purchase-orders/:id/cancel')
  @HttpCode(200)
  @RequirePermission('src.po.cancel')
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.pos.cancel(id, parse(S.CancelIn, b));
  }
  @Post('purchase-orders/:id/cancel-balance')
  @HttpCode(200)
  @RequirePermission('src.po.cancel')
  cancelBalance(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.pos.cancelBalance(id, parse(S.CancelIn, b));
  }
}
