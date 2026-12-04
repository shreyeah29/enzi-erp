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
import { AppError } from '../../platform/errors/app-error.js';
import { parse } from '../../platform/http/validation.js';
import { Public, RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { CustomerSession } from '../oms/index.js';
import { ReturnService } from './return.service.js';
import * as S from './rtn.schemas.js';
import { StoreCreditService } from './store-credit.service.js';

type H = Record<string, unknown>;

/** Back Office (spec §8.2 RTN row): returns, inspection, store credit and reports. */
@Controller('admin/rtn')
export class RtnAdminController {
  constructor(
    @Inject(ReturnService) private readonly returns: ReturnService,
    @Inject(StoreCreditService) private readonly credit: StoreCreditService,
  ) {}

  @Get('returns') @RequirePermission('rtn.return.view') list(@Query() q: unknown) {
    return this.returns.list(parse(S.ReturnListQuery, q));
  }
  /** An online return on behalf of the customer (CS / E-commerce Ops), with the same rules as the storefront. */
  @Post('returns') @RequirePermission('rtn.return.create') create(@Body() b: unknown) {
    const v = parse(S.AdminReturnIn, b);
    return this.returns.requestOnline(v.orderNo, v, null);
  }
  @Get('returns/:id') @RequirePermission('rtn.return.view') get(@Param('id', ParseUUIDPipe) id: string) {
    return this.returns.view(id);
  }
  @Post('returns/:id/approve')
  @HttpCode(200)
  @RequirePermission('rtn.return.approve')
  approve(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.returns.approve(id, parse(S.ApproveIn, b ?? {}));
  }
  @Post('returns/:id/reject')
  @HttpCode(200)
  @RequirePermission('rtn.return.approve')
  reject(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.returns.reject(id, parse(S.RejectIn, b));
  }
  @Post('returns/:id/pickup')
  @HttpCode(200)
  @RequirePermission('rtn.return.receive')
  pickup(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.returns.pickupUpdate(id, parse(S.PickupIn, b));
  }
  @Post('returns/:id/receive')
  @HttpCode(200)
  @RequirePermission('rtn.return.receive')
  receive(@Param('id', ParseUUIDPipe) id: string) {
    return this.returns.receive(id);
  }
  @Post('returns/:id/inspect')
  @HttpCode(200)
  @RequirePermission('rtn.return.inspect')
  inspect(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.returns.inspect(id, parse(S.InspectIn, b));
  }
  @Post('returns/:id/complete')
  @HttpCode(200)
  @RequirePermission('rtn.return.inspect')
  complete(@Param('id', ParseUUIDPipe) id: string) {
    return this.returns.complete(id);
  }

  @Get('store-credit/:customerId') @RequirePermission('rtn.store_credit.view') storeCredit(
    @Param('customerId', ParseUUIDPipe) customerId: string,
  ) {
    return this.credit.view(customerId);
  }

  @Get('reports/returns-by-reason') @RequirePermission('rtn.report.view') byReason(@Query() q: unknown) {
    return this.returns.byReason(parse(S.ReportQuery, q));
  }
  @Get('reports/store-credit-liability') @RequirePermission('rtn.report.view') liability() {
    return this.credit.liability();
  }
  @Get('reports/exchanges') @RequirePermission('rtn.report.view') exchanges() {
    return this.returns.exchanges();
  }

  @Get('settings') @RequirePermission('rtn.return.view') settings() {
    return this.returns.settings();
  }
  @Patch('settings/:key') @RequirePermission('rtn.setting.manage') setSetting(
    @Param('key') key: string,
    @Body() b: unknown,
  ) {
    if (!(S.SETTING_KEYS as readonly string[]).includes(key)) throw AppError.notFound('Setting', key);
    return this.returns.setSetting(key, parse(S.SettingPatch, b).value);
  }
}

/** Storefront (spec §8.2 OMS `/me/store-credit`, `/me/orders/{no}/returns`): the signed-in customer's token. */
@Controller('commerce/me')
export class RtnCommerceController {
  constructor(
    @Inject(ReturnService) private readonly returns: ReturnService,
    @Inject(StoreCreditService) private readonly credit: StoreCreditService,
    @Inject(CustomerSession) private readonly session: CustomerSession,
  ) {}

  @Public() @Get('store-credit') async storeCredit(@Headers() h: H) {
    return this.credit.view(await this.session.require(h));
  }
  @Public() @Get('orders/:orderNo/returns') async list(@Param('orderNo') no: string, @Headers() h: H) {
    return this.returns.forOrder(no, await this.session.require(h));
  }
  @Public() @Post('orders/:orderNo/returns') async create(
    @Param('orderNo') no: string,
    @Body() b: unknown,
    @Headers() h: H,
  ) {
    const customerId = await this.session.require(h);
    return this.returns.requestOnline(no, parse(S.ReturnRequestIn, b), customerId);
  }
}
