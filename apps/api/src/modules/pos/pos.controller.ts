import {
  Body,
  type CallHandler,
  Controller,
  Delete,
  type ExecutionContext,
  Get,
  Headers,
  HttpCode,
  Inject,
  Injectable,
  type NestInterceptor,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import type { Observable } from 'rxjs';
import { ifMatch } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { StockService } from '../inv/index.js';
import { SimilarItemService } from '../rpl/index.js';
import { assertNoPriceFields, assertOnline } from './pos-guards.js';
import * as S from './pos.schemas.js';
import { DEVICE_HEADER, RegisterService } from './register.service.js';
import { SaleService } from './sale.service.js';
import { SessionService } from './session.service.js';

type Id = string;
interface HttpReq {
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

/** AC-27: every POS write is refused if it carries a discount, price or override field, whatever the route. */
@Injectable()
export class NoPriceFieldsInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<HttpReq & { method: string }>();
    if (req.method !== 'GET') assertNoPriceFields(req.body);
    return next.handle();
  }
}

/** ENZI Store surface (spec §8.2 POS rows, base `/api/v1/store`). */
@Controller('store/pos')
@UseInterceptors(NoPriceFieldsInterceptor)
export class PosStoreController {
  constructor(
    @Inject(RegisterService) private readonly registers: RegisterService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(SaleService) private readonly sales: SaleService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(SimilarItemService) private readonly similar: SimilarItemService,
  ) {}

  // ---------- registers and sessions ----------
  @Get('registers') @RequirePermission('pos.register.view') registerList(@Query() q: unknown) {
    return this.registers.list(parse(S.RegisterQuery, q));
  }
  @Post('registers/:id/sessions/open')
  @RequirePermission('pos.session.open')
  open(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown, @Headers(DEVICE_HEADER) token?: string) {
    return this.sessions.open(id, parse(S.OpenSessionIn, b), token);
  }
  @Get('registers/:id/sessions/current') @RequirePermission('pos.session.view') current(
    @Param('id', ParseUUIDPipe) id: Id,
  ) {
    return this.sessions.current(id);
  }
  @Get('sessions/:id') @RequirePermission('pos.session.view') session(@Param('id', ParseUUIDPipe) id: Id) {
    return this.sessions.get(id);
  }
  @Post('sessions/:id/start-close')
  @HttpCode(200)
  @RequirePermission('pos.session.close')
  startClose(@Param('id', ParseUUIDPipe) id: Id) {
    return this.sessions.startClose(id);
  }
  @Post('sessions/:id/counts')
  @HttpCode(200)
  @RequirePermission('pos.session.close')
  counts(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sessions.submitCounts(id, parse(S.CountsIn, b));
  }
  @Get('sessions/:id/expected') @RequirePermission('pos.session.view') expected(
    @Param('id', ParseUUIDPipe) id: Id,
  ) {
    return this.sessions.expected(id);
  }
  @Post('sessions/:id/close')
  @HttpCode(200)
  @RequirePermission('pos.session.close')
  close(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sessions.close(id, parse(S.CloseIn, b));
  }

  // ---------- sales ----------
  @Post('sales') @RequirePermission('pos.sale.create') cart(@Body() b: unknown) {
    return this.sales.createCart(parse(S.CartIn, b));
  }
  @Get('sales/lookup') @RequirePermission('pos.sale.view') lookup(@Query() q: unknown) {
    return this.sales.lookup(parse(S.LookupQuery, q));
  }
  @Get('sales/:id') @RequirePermission('pos.sale.view') sale(@Param('id', ParseUUIDPipe) id: Id) {
    return this.sales.get(id);
  }
  @Post('sales/:id/lines')
  @HttpCode(200)
  @RequirePermission('pos.sale.create')
  addLine(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sales.addLine(id, parse(S.LineIn, b));
  }
  @Delete('sales/:id/lines/:lineId') @RequirePermission('pos.sale.create') removeLine(
    @Param('id', ParseUUIDPipe) id: Id,
    @Param('lineId', ParseUUIDPipe) lineId: Id,
  ) {
    return this.sales.removeLine(id, lineId);
  }
  @Post('sales/:id/customer')
  @HttpCode(200)
  @RequirePermission('pos.sale.create')
  customer(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sales.setCustomer(id, parse(S.CustomerIn, b));
  }
  @Post('sales/:id/payments')
  @HttpCode(200)
  @RequirePermission('pos.sale.create')
  pay(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sales.addPayment(id, parse(S.PaymentIn, b));
  }
  @Post('sales/:id/payments/:paymentId/result')
  @HttpCode(200)
  @RequirePermission('pos.sale.create')
  payResult(
    @Param('id', ParseUUIDPipe) id: Id,
    @Param('paymentId', ParseUUIDPipe) pid: Id,
    @Body() b: unknown,
  ) {
    return this.sales.paymentResult(id, pid, parse(S.PaymentResultIn, b));
  }
  @Post('sales/:id/payments/:paymentId/void')
  @HttpCode(200)
  @RequirePermission('pos.sale.create')
  payVoid(
    @Param('id', ParseUUIDPipe) id: Id,
    @Param('paymentId', ParseUUIDPipe) pid: Id,
    @Body() b: unknown,
  ) {
    return this.sales.voidPayment(id, pid, parse(S.PaymentVoidIn, b ?? {}));
  }
  /** Online only (AC-28): the request must come live from the till; the Idempotency-Key makes retries safe. */
  @Post('sales/:id/complete')
  @HttpCode(200)
  @RequirePermission('pos.sale.create')
  complete(@Param('id', ParseUUIDPipe) id: Id, @Req() req: HttpReq) {
    assertOnline(req.body, req.headers);
    const token = req.headers[DEVICE_HEADER];
    return this.sales.complete(id, parse(S.CompleteIn, req.body), token);
  }
  @Post('sales/:id/void')
  @HttpCode(200)
  @RequirePermission('pos.sale.void')
  void(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sales.requestVoid(id, parse(S.VoidIn, b));
  }
  /** The Store Manager approves or rejects the void on the till with their PIN (§10.4 Admin). */
  @Post('sales/:id/void/decision')
  @HttpCode(200)
  @RequirePermission('pos.sale.view')
  voidDecision(
    @Param('id', ParseUUIDPipe) id: Id,
    @Body() b: unknown,
    @Headers(DEVICE_HEADER) token?: string,
  ) {
    return this.sales.decideVoidOnTill(id, parse(S.TillVoidDecisionIn, b), token);
  }
  @Post('sales/:id/hold')
  @HttpCode(200)
  @RequirePermission('pos.sale.create')
  hold(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sales.hold(id, parse(S.HoldIn, b ?? {}));
  }
  @Post('sales/:id/recall')
  @HttpCode(200)
  @RequirePermission('pos.sale.create')
  recall(@Param('id', ParseUUIDPipe) id: Id) {
    return this.sales.recall(id);
  }
  @Get('sessions/:id/held-sales') @RequirePermission('pos.sale.view') heldSales(
    @Param('id', ParseUUIDPipe) id: Id,
  ) {
    return this.sales.held(id);
  }
  @Get('sales/:id/receipt') @RequirePermission('pos.sale.view') receipt(@Param('id', ParseUUIDPipe) id: Id) {
    return this.sales.getReceipt(id);
  }
  @Post('sales/:id/reprint')
  @HttpCode(200)
  @RequirePermission('pos.receipt.reprint')
  reprint(@Param('id', ParseUUIDPipe) id: Id) {
    return this.sales.reprint(id);
  }
  @Post('sales/:id/receipt/send')
  @HttpCode(200)
  @RequirePermission('pos.receipt.reprint')
  sendReceipt(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sales.sendReceipt(id, parse(S.SendReceiptIn, b));
  }

  // ---------- returns and exchanges ----------
  @Post('returns') @RequirePermission('pos.return.create') createReturn(@Body() b: unknown) {
    return this.sales.createReturn(parse(S.ReturnIn, b));
  }
  @Post('returns/:id/lines')
  @HttpCode(200)
  @RequirePermission('pos.return.create')
  returnLine(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sales.addReturnLine(id, parse(S.ReturnLineIn, b));
  }
  @Post('returns/:id/inspect')
  @HttpCode(200)
  @RequirePermission('pos.return.create')
  inspect(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sales.inspect(id, parse(S.InspectIn, b));
  }
  @Post('returns/:id/complete')
  @HttpCode(200)
  @RequirePermission('pos.return.create')
  completeReturn(@Param('id', ParseUUIDPipe) id: Id, @Req() req: HttpReq) {
    assertOnline(req.body, req.headers);
    return this.sales.complete(id, parse(S.CompleteIn, req.body), req.headers[DEVICE_HEADER]);
  }

  // ---------- stock (AC-30, DQ 8.8, 9.12) ----------
  @Get('stock/group-enquiry') @RequirePermission('inv.stock.group_enquiry') groupEnquiry(
    @Query() q: unknown,
  ) {
    return this.stock.groupEnquiry(parse(S.GroupEnquiryQuery, q));
  }
  @Get('similar-items') @RequirePermission('rpl.similar.view') similarItems(@Query() q: unknown) {
    return this.similar.suggest(parse(S.SimilarQuery, q));
  }
}

/** Back Office: registers (IT), session reconciliation (HO Finance), sales list. */
@Controller('admin/pos')
@UseInterceptors(NoPriceFieldsInterceptor)
export class PosAdminController {
  constructor(
    @Inject(RegisterService) private readonly registers: RegisterService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(SaleService) private readonly sales: SaleService,
  ) {}

  @Get('registers') @RequirePermission('pos.register.view') registerList(@Query() q: unknown) {
    return this.registers.list(parse(S.RegisterQuery, q));
  }
  @Post('registers') @RequirePermission('pos.register.manage') createRegister(@Body() b: unknown) {
    return this.registers.create(parse(S.RegisterIn, b));
  }
  @Patch('registers/:id') @RequirePermission('pos.register.manage') updateRegister(
    @Param('id', ParseUUIDPipe) id: Id,
    @Body() b: unknown,
    @Headers('if-match') im?: string,
  ) {
    return this.registers.update(id, parse(S.RegisterPatch, b), ifMatch(im));
  }
  @Get('sessions') @RequirePermission('pos.session.view') sessionList(@Query() q: unknown) {
    return this.sessions.list(parse(S.SessionListQuery, q));
  }
  @Get('sessions/:id') @RequirePermission('pos.session.view') session(@Param('id', ParseUUIDPipe) id: Id) {
    return this.sessions.get(id);
  }
  @Post('sessions/:id/reconcile')
  @HttpCode(200)
  @RequirePermission('pos.session.reconcile')
  reconcile(@Param('id', ParseUUIDPipe) id: Id, @Body() b: unknown) {
    return this.sessions.reconcile(id, parse(S.ReconcileIn, b));
  }
  @Get('sales') @RequirePermission('pos.sale.view') saleList(@Query() q: unknown) {
    return this.sales.list(parse(S.SaleListQuery, q));
  }
  @Get('sales/:id') @RequirePermission('pos.sale.view') sale(@Param('id', ParseUUIDPipe) id: Id) {
    return this.sales.get(id);
  }
  @Get('sales/:id/receipt') @RequirePermission('pos.sale.view') receipt(@Param('id', ParseUUIDPipe) id: Id) {
    return this.sales.getReceipt(id);
  }
}
