import { Controller, Get, HttpCode, Inject, Res } from '@nestjs/common';
import type { HealthResponse } from '@enzi/contracts';
import { Public } from '../iam/permissions.decorator.js';
import { HealthService } from './health.service.js';

interface StatusSettable {
  status(code: number): unknown;
}

/** Liveness and readiness for load balancers and uptime checks (spec §7.11). Not authenticated. */
@Controller('health')
export class HealthController {
  constructor(@Inject(HealthService) private readonly health: HealthService) {}

  @Public()
  @Get()
  @HttpCode(200)
  async get(@Res({ passthrough: true }) res: StatusSettable): Promise<HealthResponse> {
    const body = await this.health.check();
    if (body.status !== 'ok') res.status(503);
    return body;
  }
}
