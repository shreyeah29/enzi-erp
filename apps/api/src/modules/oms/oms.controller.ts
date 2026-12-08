import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Db } from '../../platform/db/db.js';
import type { RawBodyReq } from '../../platform/http/webhook-signature.js';
import { insertRow, toApiAll } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { Public, RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { ENV, type Env } from '../../platform/config/env.js';
import {
  assertCsrfHeader,
  clearRefreshCookie,
  type CookieResponse,
  CSRF_HEADER,
  CUSTOMER_REFRESH_COOKIE,
  readCookie,
  refreshTokenFrom,
  withRefreshCookie,
} from '../../platform/iam/session-cookie.js';
import { CatalogueService } from './catalogue.service.js';
import { CustomerSession } from './customer-session.js';
import { FulfilmentService } from './fulfilment.service.js';
import * as S from './oms.schemas.js';
import { OrderService } from './order.service.js';
import { COURIER, type CourierPort, PAYMENT_GATEWAY, type PaymentGatewayPort } from './ports.js';
import { WebhookInbox } from './webhook-inbox.service.js';

type H = Record<string, unknown>;

/** Storefront Commerce API (spec §8.2 OMS `/api/v1/commerce`). Public routes; customer routes use the customer token. */
@Controller('commerce')
export class CommerceController {
  constructor(
    @Inject(CatalogueService) private readonly catalogue: CatalogueService,
    @Inject(OrderService) private readonly orders: OrderService,
    @Inject(CustomerSession) private readonly session: CustomerSession,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** The customer refresh token goes into the httpOnly `enzi_crt` cookie, not the JSON body (SECURITY_REVIEW M2). */
  private cookie<T extends { refreshToken?: string }>(res: CookieResponse, r: T) {
    return withRefreshCookie(res, CUSTOMER_REFRESH_COOKIE, this.session.refreshMaxAgeSeconds, this.env, r);
  }

  @Public() @Get('catalogue/styles') async styles(@Query() q: unknown, @Headers() h: H) {
    return this.catalogue.listStyles(parse(S.CatalogueQuery, q), await this.session.optional(h));
  }
  @Public() @Get('catalogue/styles/:code') async style(@Param('code') code: string, @Headers() h: H) {
    return this.catalogue.style(code, await this.session.optional(h));
  }
  @Public() @Get('availability') availability(@Query() q: unknown) {
    return this.catalogue.availability(parse(S.AvailabilityQuery, q).skuIds);
  }
  @Public() @Get('payment-methods') paymentMethods() {
    return this.orders.paymentMethods();
  }

  // ---------- phone + OTP ----------
  @Public() @Post('auth/otp/request') @HttpCode(200) otpRequest(@Body() b: unknown) {
    return this.orders.requestOtp(parse(S.OtpRequestIn, b));
  }
  @Public() @Post('auth/otp/verify') @HttpCode(200) async otpVerify(
    @Body() b: unknown,
    @Res({ passthrough: true }) res: CookieResponse,
  ) {
    return this.cookie(res, await this.orders.verifyOtp(parse(S.OtpVerifyIn, b)));
  }
  /** Renew the customer token from the refresh cookie; needs the `X-Requested-With` header (CSRF). */
  @Public() @Post('auth/refresh') @HttpCode(200) async refresh(
    @Headers() h: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: CookieResponse,
  ) {
    return this.cookie(res, await this.session.refresh(refreshTokenFrom(h, CUSTOMER_REFRESH_COOKIE)));
  }
  @Public() @Post('auth/logout') @HttpCode(204) async logout(
    @Headers() h: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: CookieResponse,
  ) {
    assertCsrfHeader(h[CSRF_HEADER]);
    const token = readCookie(h.cookie, CUSTOMER_REFRESH_COOKIE.name);
    if (token) await this.session.logout(token);
    clearRefreshCookie(res, CUSTOMER_REFRESH_COOKIE, this.env);
  }

  // ---------- cart and checkout ----------
  @Public() @Post('cart') async createCart(@Body() b: unknown, @Headers() h: H) {
    return this.catalogue.createCart(parse(S.CartIn, b), await this.session.optional(h));
  }
  @Public() @Get('cart/:token') async cart(@Param('token') token: string, @Headers() h: H) {
    return this.catalogue.getCart(token, await this.session.optional(h));
  }
  @Public() @Post('cart/:token/lines') @HttpCode(200) async cartLine(
    @Param('token') token: string,
    @Body() b: unknown,
    @Headers() h: H,
  ) {
    return this.catalogue.setCartLine(token, parse(S.CartLineIn, b), await this.session.optional(h));
  }
  @Public() @Post('checkout') async checkout(
    @Body() b: unknown,
    @Headers() h: H,
    @Res({ passthrough: true }) res: CookieResponse,
  ) {
    return this.cookie(
      res,
      await this.orders.checkout(parse(S.CheckoutIn, b), await this.session.optional(h)),
    );
  }

  // ---------- the signed-in customer ----------
  @Public() @Get('me') async me(@Headers() h: H) {
    return this.orders.me(await this.session.require(h));
  }
  @Public() @Get('me/orders') async myOrders(@Headers() h: H) {
    return this.orders.myOrders(await this.session.require(h));
  }
  @Public() @Get('me/orders/:orderNo') async myOrder(@Param('orderNo') no: string, @Headers() h: H) {
    return this.orders.myOrder(no, await this.session.require(h));
  }
  @Public() @Get('me/consents') async myConsents(@Headers() h: H) {
    return this.orders.myConsents(await this.session.require(h));
  }
  @Public() @Put('me/consents') async updateMyConsents(@Body() b: unknown, @Headers() h: H) {
    return this.orders.updateMyConsents(await this.session.require(h), parse(S.MyConsentsIn, b));
  }
  @Public() @Post('me/orders/:orderNo/payment/verify') @HttpCode(200) async verify(
    @Param('orderNo') no: string,
    @Headers() h: H,
  ) {
    return this.orders.verifyPayment(no, await this.session.require(h));
  }
  @Public() @Post('me/orders/:orderNo/lines/:lineId/cancel') @HttpCode(200) async cancel(
    @Param('orderNo') no: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() b: unknown,
    @Headers() h: H,
  ) {
    return this.orders.cancelLine(
      no,
      lineId,
      await this.session.require(h),
      parse(S.CancelLineIn, b ?? {}).note,
    );
  }
  @Public() @Post('me/orders/:orderNo/lines/:lineId/change-size') @HttpCode(200) async changeSize(
    @Param('orderNo') no: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() b: unknown,
    @Headers() h: H,
  ) {
    return this.orders.changeSize(no, lineId, await this.session.require(h), parse(S.ChangeSizeIn, b));
  }
}

/** Back Office: e-commerce operations (spec §8.2 OMS admin `/orders`, `/fulfilments`). */
@Controller('admin/oms')
export class OmsAdminController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(OrderService) private readonly orders: OrderService,
    @Inject(FulfilmentService) private readonly fulfilments: FulfilmentService,
  ) {}

  @Get('orders') @RequirePermission('oms.order.view') list(@Query() q: unknown) {
    return this.orders.list(parse(S.OrderListQuery, q));
  }
  @Get('orders/:id') @RequirePermission('oms.order.view') get(@Param('id', ParseUUIDPipe) id: string) {
    return this.orders.view(id);
  }
  @Post('orders/:id/cancel-lines')
  @HttpCode(200)
  @RequirePermission('oms.order.manage')
  cancelLines(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    const v = parse(S.AdminCancelIn, b);
    return this.orders.cancelLines(id, v.lineIds, {
      initiatedBy: 'ops',
      reasonCode: v.reasonCode,
      note: v.note,
    });
  }
  @Get('fulfilments') @RequirePermission('oms.order.view') listFulfilments(@Query() q: unknown) {
    return this.fulfilments.list(parse(S.FulfilmentListQuery, q));
  }
  @Get('fulfilments/:id') @RequirePermission('oms.order.view') fulfilment(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.fulfilments.get(id);
  }
  @Post('fulfilments') @RequirePermission('oms.fulfilment.manage') createFulfilment(@Body() b: unknown) {
    return this.fulfilments.create(parse(S.FulfilmentCreateIn, b));
  }
  @Post('fulfilments/:id/book-courier')
  @HttpCode(200)
  @RequirePermission('oms.fulfilment.manage')
  book(@Param('id', ParseUUIDPipe) id: string) {
    return this.fulfilments.bookCourier(id);
  }
  /** Manual status update screen (I3 failure handling) when the courier's webhook does not arrive. */
  @Post('fulfilments/:id/delivery-events')
  @HttpCode(200)
  @RequirePermission('oms.fulfilment.manage')
  deliveryEvent(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.fulfilments.manualEvent(id, parse(S.ManualDeliveryEventIn, b));
  }
  @Post('fulfilments/:id/rto')
  @HttpCode(200)
  @RequirePermission('oms.fulfilment.manage')
  rto(@Param('id', ParseUUIDPipe) id: string) {
    return this.fulfilments.initiateRto(id);
  }

  // ---------- settings ----------
  @Get('shipping-rules') @RequirePermission('oms.order.view') async shippingRules() {
    return toApiAll(await this.db.query(`SELECT * FROM om.shipping_charge_rule ORDER BY order_value_below`));
  }
  @Post('shipping-rules') @RequirePermission('oms.setting.manage') addShippingRule(@Body() b: unknown) {
    const v = parse(S.ShippingRuleIn, b);
    return this.db.tx(() => insertRow(this.db, 'om.shipping_charge_rule', v));
  }

  // ---------- reports (§4.12 (e)) ----------
  @Get('reports/not-shipped') @RequirePermission('oms.report.view') notShipped() {
    return this.orders.notShippedReport();
  }
  @Get('reports/sales-by-channel') @RequirePermission('oms.report.view') sales() {
    return this.orders.salesByChannel();
  }
  @Get('reports/failed-deliveries') @RequirePermission('oms.report.view') failed() {
    return this.fulfilments.failedDeliveries();
  }
  @Get('reports/cancellation-reasons') @RequirePermission('oms.report.view') reasons() {
    return this.orders.cancellationReasons();
  }
  @Get('reports/courier-performance') @RequirePermission('oms.report.view') couriers() {
    return this.fulfilments.courierPerformance();
  }
}

/** Provider webhooks (spec §8.2 `/api/v1/webhooks/{payment-gateway, courier}`): signature-verified, idempotent. */
@Controller('webhooks')
export class OmsWebhookController {
  constructor(
    @Inject(WebhookInbox) private readonly inbox: WebhookInbox,
    @Inject(OrderService) private readonly orders: OrderService,
    @Inject(FulfilmentService) private readonly fulfilments: FulfilmentService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGatewayPort,
    @Inject(COURIER) private readonly courier: CourierPort,
  ) {}

  @Public() @Post('payment-gateway') @HttpCode(200) async payment(
    @Body() b: unknown,
    @Req() req: RawBodyReq,
    @Headers('x-enzi-signature') sig?: string,
  ) {
    const ev = this.gateway.parseWebhook(b, sig, req);
    return this.inbox.receive(`payment:${this.gateway.name}`, ev, b, () => this.orders.onGatewayEvent(ev!));
  }

  @Public() @Post('courier') @HttpCode(200) async courierEvent(
    @Body() b: unknown,
    @Req() req: RawBodyReq,
    @Headers('x-enzi-signature') sig?: string,
  ) {
    const ev = this.courier.parseWebhook(b, sig, req);
    return this.inbox.receive(`courier:${this.courier.name}`, ev, b, () =>
      this.fulfilments.onCourierEvent(ev!),
    );
  }
}
