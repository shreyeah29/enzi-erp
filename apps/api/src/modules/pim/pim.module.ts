import { Module } from '@nestjs/common';
import { FinModule } from '../fin/index.js';
import { MaterialService } from './material.service.js';
import { PimController } from './pim.controller.js';
import { PriceService } from './price.service.js';
import { RangeService } from './range.service.js';
import { SellabilityService } from './sellability.service.js';
import { StyleService } from './style.service.js';

/** PIM: Product & Merchandise (spec §4.2). Single source of truth for SKUs, materials and prices. */
@Module({
  imports: [FinModule],
  controllers: [PimController],
  providers: [RangeService, StyleService, MaterialService, PriceService, SellabilityService],
  exports: [StyleService, MaterialService, PriceService, SellabilityService, RangeService],
})
export class PimModule {}
