import { Module } from '@nestjs/common';
import { CoreModule } from './platform/core.module.js';
import { HealthModule } from './platform/health/index.js';

@Module({ imports: [CoreModule, HealthModule] })
export class AppModule {}
