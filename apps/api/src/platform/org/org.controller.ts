import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { ifMatch } from '../db/sql.js';
import { parse } from '../http/validation.js';
import { RequirePermission } from '../iam/permissions.decorator.js';
import { NumberingService } from '../numbering/numbering.service.js';
import * as S from './org.schemas.js';
import { OrgService } from './org.service.js';

@Controller('admin')
export class OrgController {
  constructor(
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
  ) {}

  @Get('legal-entities')
  @RequirePermission('org.legal_entity.view')
  legalEntities() {
    return this.org.listLegalEntities();
  }

  @Post('legal-entities')
  @RequirePermission('org.legal_entity.manage')
  createLegalEntity(@Body() b: unknown) {
    return this.org.createLegalEntity(parse(S.LegalEntityIn, b));
  }

  @Patch('legal-entities/:id')
  @RequirePermission('org.legal_entity.manage')
  updateLegalEntity(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') v?: string,
  ) {
    return this.org.updateLegalEntity(id, parse(S.LegalEntityPatch, b), ifMatch(v));
  }

  @Get('tax-registrations')
  @RequirePermission('org.legal_entity.view')
  taxRegistrations(@Query('legalEntityId') le?: string) {
    return this.org.listTaxRegistrations(le);
  }

  @Post('tax-registrations')
  @RequirePermission('org.legal_entity.manage')
  createTaxRegistration(@Body() b: unknown) {
    return this.org.createTaxRegistration(parse(S.TaxRegistrationIn, b));
  }

  @Get('locations')
  @RequirePermission('org.location.view')
  locations(@Query() q: unknown) {
    return this.org.listLocations(
      parse(z.object({ type: z.string().optional(), legalEntityId: z.uuid().optional() }), q),
    );
  }

  @Post('locations')
  @RequirePermission('org.location.manage')
  createLocation(@Body() b: unknown) {
    return this.org.createLocation(parse(S.LocationIn, b));
  }

  @Patch('locations/:id')
  @RequirePermission('org.location.manage')
  updateLocation(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') v?: string,
  ) {
    return this.org.updateLocation(id, parse(S.LocationPatch, b), ifMatch(v));
  }

  @Get('currencies')
  @RequirePermission('org.fx.view')
  currencies() {
    return this.org.listCurrencies();
  }

  @Get('fx-rates')
  @RequirePermission('org.fx.view')
  fxRates(@Query() q: unknown) {
    return this.org.listFxRates(
      parse(
        z.object({
          from: z.string().optional(),
          to: z.string().optional(),
          dateFrom: z.iso.date().optional(),
        }),
        q,
      ),
    );
  }

  @Post('fx-rates')
  @RequirePermission('org.fx.manage')
  recordFx(@Body() b: unknown) {
    return this.org.recordFxRate(parse(S.FxRateIn, b));
  }

  @Get('uoms')
  @RequirePermission('org.location.view')
  uoms() {
    return this.org.listUoms();
  }

  @Get('uom-conversions')
  @RequirePermission('org.location.view')
  uomConversions(@Query('materialId') m?: string) {
    return this.org.listUomConversions(m);
  }

  @Post('uom-conversions')
  @RequirePermission('org.master.manage')
  upsertUomConversion(@Body() b: unknown) {
    return this.org.upsertUomConversion(parse(S.UomConversionIn, b));
  }

  @Get('reason-codes')
  @RequirePermission('org.location.view')
  reasonCodes(@Query('domain') d?: string) {
    return this.org.listReasonCodes(d);
  }

  @Post('reason-codes')
  @RequirePermission('org.master.manage')
  createReasonCode(@Body() b: unknown) {
    return this.org.createReasonCode(parse(S.ReasonCodeIn, b));
  }

  @Get('number-series')
  @RequirePermission('org.number_series.manage')
  series(@Query('legalEntityId') le?: string) {
    return this.numbering.listSeries(le);
  }

  @Post('number-series')
  @RequirePermission('org.number_series.manage')
  createSeries(@Body() b: unknown) {
    return this.numbering.createSeries(parse(S.NumberSeriesIn, b));
  }

  @Get('fiscal-periods')
  @RequirePermission('org.legal_entity.view')
  periods(@Query('legalEntityId', ParseUUIDPipe) le: string) {
    return this.numbering.listPeriods(le);
  }

  @Post('fiscal-years')
  @RequirePermission('fin.period.manage')
  createYear(@Body() b: unknown) {
    return this.numbering.createFiscalYear(parse(S.FiscalYearIn, b));
  }

  @Post('fiscal-periods/:id/status')
  @RequirePermission('fin.period.manage')
  setStatus(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') v?: string) {
    const { status } = parse(z.object({ status: z.enum(['open', 'soft_closed', 'closed']) }), b);
    return this.numbering.setPeriodStatus(id, status, ifMatch(v));
  }
}
