import { Module } from '@nestjs/common';
import { PimModule } from '../pim/index.js';
import { DevController } from './dev.controller.js';
import { DevService } from './dev.service.js';
import { SampleService } from './sample.service.js';
import { TechPackService } from './tech-pack.service.js';

/** DEV: Design & Development (spec §4.3). Tech packs, measurement specs, BOM, samples and the bulk-approval gate. */
@Module({
  imports: [PimModule],
  controllers: [DevController],
  providers: [DevService, TechPackService, SampleService],
  exports: [DevService],
})
export class DevModule {}
