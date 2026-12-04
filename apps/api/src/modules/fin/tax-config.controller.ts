import { Body, Controller, Get, Inject, Post, Query } from '@nestjs/common';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { HsnIn, TaxConfigService, TaxRuleIn } from './tax-config.service.js';

@Controller('admin/tax')
export class TaxConfigController {
  constructor(@Inject(TaxConfigService) private readonly tax: TaxConfigService) {}

  @Get('hsn-codes')
  @RequirePermission('tax.config.view', 'pim.style.view')
  hsn() {
    return this.tax.hsnCodes();
  }

  @Post('hsn-codes')
  @RequirePermission('tax.config.propose')
  createHsn(@Body() b: unknown) {
    return this.tax.createHsn(parse(HsnIn, b));
  }

  @Get('rate-rules')
  @RequirePermission('tax.config.view')
  rules(@Query('hsnCodeId') h?: string) {
    return this.tax.rules(h);
  }

  @Post('rate-rules')
  @RequirePermission('tax.config.propose')
  propose(@Body() b: unknown) {
    return this.tax.proposeRule(parse(TaxRuleIn, b));
  }
}
