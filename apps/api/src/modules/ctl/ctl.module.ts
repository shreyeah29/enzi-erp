import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { CtlController } from './ctl.controller.js';
import { ExceptionService } from './exception.service.js';

/** CTL: control tower (spec §4.18). M2 delivers the exception register; dashboards and report packs follow in M4. */
@Module({
  controllers: [CtlController],
  providers: [ExceptionService],
  exports: [ExceptionService],
})
export class CtlModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(ExceptionService) private readonly ex: ExceptionService,
  ) {}

  onModuleInit() {
    this.scheduler.register({
      code: 'ctl.exception_escalation',
      every: 15 * 60_000,
      run: async () => ({ escalated: await this.ex.escalateOverdue() }),
    });
    this.scheduler.register({
      code: 'ctl.exception_autoclose',
      dailyAt: '02:30',
      run: async () => ({ closed: await this.ex.autoClose() }),
    });
  }
}
