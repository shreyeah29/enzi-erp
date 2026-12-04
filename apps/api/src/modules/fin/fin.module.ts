import { Module } from '@nestjs/common';
import { TaxConfigController } from './tax-config.controller.js';
import { TaxConfigService } from './tax-config.service.js';

/** FIN (spec §4.16). M1 holds the tax masters; ledgers, AP and payment runs arrive in M3. */
@Module({ controllers: [TaxConfigController], providers: [TaxConfigService], exports: [TaxConfigService] })
export class FinModule {}
