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
import { z } from 'zod';
import { ifMatch, toApi } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { Public, RequirePermission } from '../../platform/iam/permissions.decorator.js';
import * as S from './crm.schemas.js';
import { CustomerService } from './customer.service.js';
import { LoyaltyService } from './loyalty.service.js';
import { OtpService } from './otp.service.js';
import { PrivacyService } from './privacy.service.js';

const DaysQuery = z.object({ days: z.coerce.number().int().min(1).max(366).default(30) });
const StatusQuery = z.object({ status: z.enum(['requested', 'approved', 'rejected']).optional() });

/** Back Office: customers, memberships, programme, offers, privacy and reports (spec §8.2 CRM row). */
@Controller('admin/crm')
export class CrmAdminController {
  constructor(
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
    @Inject(PrivacyService) private readonly privacy: PrivacyService,
  ) {}

  // ---------- customers ----------
  @Get('customers') @RequirePermission('crm.customer.view') list(@Query() q: unknown) {
    return this.customers.list(parse(S.CustomerListQuery, q));
  }
  @Post('customers') @RequirePermission('crm.customer.create') async create(@Body() b: unknown) {
    const v = parse(S.CustomerIn, b);
    const { customer } = await this.customers.create(v, v.locationId ? 'store' : 'online', 'back_office');
    return this.customers.get(customer.id);
  }
  @Post('customers/merge')
  @HttpCode(200)
  @RequirePermission('crm.customer.merge')
  merge(@Body() b: unknown) {
    return this.privacy.requestMerge(parse(S.MergeIn, b));
  }
  @Get('customers/:id') @RequirePermission('crm.customer.view') get(@Param('id', ParseUUIDPipe) id: string) {
    return this.customers.get(id);
  }
  @Patch('customers/:id')
  @RequirePermission('crm.customer.modify')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') v?: string) {
    return this.customers.update(id, parse(S.CustomerPatch, b), ifMatch(v));
  }
  @Get('customers/:id/summary') @RequirePermission('crm.member.view') summary(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.loyalty.summary(id);
  }
  @Get('customers/:id/consents') @RequirePermission('crm.customer.view') consents(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.customers.consentHistory(id);
  }
  @Post('customers/:id/consents')
  @HttpCode(200)
  @RequirePermission('crm.customer.modify')
  recordConsents(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    const v = parse(S.ConsentsIn, b);
    return this.customers.recordConsents(id, v.consents, v.consentTextVersion, v.source, v.locationId);
  }
  @Post('customers/:id/addresses')
  @RequirePermission('crm.customer.modify')
  addAddress(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.customers.addAddress(id, parse(S.AddressIn, b));
  }

  // ---------- memberships and points ----------
  @Get('memberships') @RequirePermission('crm.member.view') memberships(@Query() q: unknown) {
    return this.loyalty.listMemberships(parse(S.MembershipListQuery, q));
  }
  @Get('memberships/:id') @RequirePermission('crm.member.view') membership(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.loyalty.getMembership(id);
  }
  @Get('memberships/:id/ledger') @RequirePermission('crm.member.view') ledger(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.loyalty.ledger(id);
  }
  @Patch('memberships/:id')
  @RequirePermission('crm.member.modify')
  patchMembership(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') v?: string,
  ) {
    return this.loyalty.patchMembership(id, parse(S.MembershipPatch, b), ifMatch(v));
  }
  @Post('points/adjust')
  @HttpCode(200)
  @RequirePermission('crm.points.adjust')
  adjust(@Body() b: unknown) {
    return this.loyalty.requestAdjustment(parse(S.AdjustIn, b));
  }
  @Get('points/adjustments') @RequirePermission('crm.member.view') adjustments(@Query() q: unknown) {
    return this.loyalty.listAdjustments(parse(StatusQuery, q).status);
  }

  // ---------- programme ----------
  @Get('tiers') @RequirePermission('crm.member.view') tiers() {
    return this.loyalty.listTiers();
  }
  @Post('tiers') @RequirePermission('crm.programme.manage') createTier(@Body() b: unknown) {
    return this.loyalty.createTier(parse(S.TierIn, b));
  }
  @Patch('tiers/:id')
  @RequirePermission('crm.programme.manage')
  updateTier(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') v?: string) {
    return this.loyalty.updateTier(id, parse(S.TierPatch, b), ifMatch(v));
  }
  @Get('programme-rules') @RequirePermission('crm.member.view') rules() {
    return this.loyalty.listRules();
  }
  @Get('programme-rules/current') @RequirePermission('crm.member.view') async currentRule() {
    return toApi(await this.loyalty.currentRule());
  }
  @Post('programme-rules') @RequirePermission('crm.programme.manage') createRule(@Body() b: unknown) {
    return this.loyalty.createRule(parse(S.ProgrammeRuleIn, b));
  }

  // ---------- member offers ----------
  @Get('member-offers') @RequirePermission('crm.offer.view') offers(@Query() q: unknown) {
    return this.loyalty.listOffers(parse(S.OfferListQuery, q));
  }
  @Post('member-offers') @RequirePermission('crm.offer.manage') issueOffer(@Body() b: unknown) {
    return this.loyalty.issueOffer(parse(S.OfferIn, b));
  }

  // ---------- deletion requests (privacy) ----------
  @Get('deletion-requests') @RequirePermission('crm.privacy.deletion.manage') deletions(@Query() q: unknown) {
    return this.privacy.listDeletions(parse(S.DeletionListQuery, q));
  }
  @Post('deletion-requests') @RequirePermission('crm.privacy.deletion.manage') createDeletion(
    @Body() b: unknown,
  ) {
    return this.privacy.createDeletion(parse(S.DeletionIn, b));
  }
  @Get('deletion-requests/:id') @RequirePermission('crm.privacy.deletion.manage') deletion(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.privacy.getDeletion(id);
  }
  @Post('deletion-requests/:id/otp')
  @HttpCode(200)
  @RequirePermission('crm.privacy.deletion.manage')
  deletionOtp(@Param('id', ParseUUIDPipe) id: string) {
    return this.privacy.sendDeletionOtp(id);
  }
  @Post('deletion-requests/:id/verify')
  @HttpCode(200)
  @RequirePermission('crm.privacy.deletion.manage')
  verifyDeletion(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.privacy.verifyDeletion(id, parse(S.DeletionVerifyIn, b));
  }
  @Post('deletion-requests/:id/execute')
  @HttpCode(200)
  @RequirePermission('crm.privacy.deletion.manage')
  executeDeletion(@Param('id', ParseUUIDPipe) id: string) {
    return this.privacy.executeDeletion(id);
  }
  @Post('deletion-requests/:id/reject')
  @HttpCode(200)
  @RequirePermission('crm.privacy.deletion.manage')
  rejectDeletion(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.privacy.rejectDeletion(id, parse(S.RejectIn, b).reason);
  }

  // ---------- reports ----------
  @Get('reports/members-by-tier') @RequirePermission('crm.report.view') membersByTier() {
    return this.loyalty.reportMembersByTier();
  }
  @Get('reports/points-liability') @RequirePermission('crm.report.view') liability() {
    return this.loyalty.reportPointsLiability();
  }
  @Get('reports/expiring-points') @RequirePermission('crm.report.view') expiring(@Query() q: unknown) {
    return this.loyalty.reportExpiringPoints(parse(DaysQuery, q).days);
  }
  @Get('reports/offer-redemption') @RequirePermission('crm.report.view') offerRedemption() {
    return this.loyalty.reportOfferRedemption();
  }
}

/** POS (Store) surface: customer panel and member actions (spec §8.2 POS `/members`, §10 customer panel). */
@Controller('store')
export class CrmStoreController {
  constructor(
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
    @Inject(OtpService) private readonly otp: OtpService,
  ) {}

  @Get('customers') @RequirePermission('crm.customer.view') lookup(@Query() q: unknown) {
    const { phone } = parse(z.object({ phone: S.Phone }), q);
    return this.customers.list({ phone, limit: 1 });
  }
  @Post('customers') @RequirePermission('crm.customer.create') async create(@Body() b: unknown) {
    const v = parse(S.CustomerIn, b);
    const { customer } = await this.customers.create(v, 'store', 'pos');
    return this.customers.view(customer, false);
  }
  @Post('customers/:id/consents')
  @HttpCode(200)
  @RequirePermission('crm.customer.modify')
  consents(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    const v = parse(S.ConsentsIn, b);
    return this.customers.recordConsents(id, v.consents, v.consentTextVersion, 'pos', v.locationId);
  }
  @Post('members/otp')
  @HttpCode(200)
  @RequirePermission('crm.member.enrol')
  enrolOtp(@Body() b: unknown) {
    return this.otp.request(parse(S.OtpRequestIn, b).phone, 'member_enrol');
  }
  @Post('members/enrol') @RequirePermission('crm.member.enrol') enrol(@Body() b: unknown) {
    return this.loyalty.enrol(parse(S.EnrolIn, b), 'store');
  }
  @Get('members/:phone/summary') @RequirePermission('crm.member.view') summary(
    @Param('phone') phone: string,
  ) {
    return this.loyalty.summaryByPhone(parse(S.Phone, phone));
  }
  @Post('members/points/redeem-otp')
  @HttpCode(200)
  @RequirePermission('crm.points.redeem')
  redeemOtp(@Body() b: unknown) {
    return this.otp.request(parse(S.OtpRequestIn, b).phone, 'points_redeem');
  }
  /** Staff enter the code the member received; the verified challenge id then goes on the points tender. */
  @Post('members/otp/verify')
  @HttpCode(200)
  @RequirePermission('crm.points.redeem', 'crm.member.enrol')
  async verifyOtp(@Body() b: unknown) {
    const v = parse(S.OtpVerifyIn, b);
    const r = await this.otp.verify(v.challengeId, v.code, { purpose: 'points_redeem' });
    return { challengeId: r.challengeId, verified: true };
  }
}

/** Storefront (Commerce): online membership by phone + OTP, public and rate-limited per phone (§7.5, AC-41). */
@Controller('commerce/membership')
export class CrmCommerceController {
  constructor(
    @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
    @Inject(OtpService) private readonly otp: OtpService,
  ) {}

  @Public() @Post('otp') @HttpCode(200) requestOtp(@Body() b: unknown) {
    return this.otp.request(parse(S.OtpRequestIn, b).phone, 'member_enrol');
  }
  @Public() @Post('enrol') async enrol(@Body() b: unknown) {
    const s = await this.loyalty.enrol(parse(S.EnrolIn, b), 'online');
    return { membership: s.membership, points: s.points };
  }
}
