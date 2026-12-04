import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { CtlReportsController } from './ctl-reports.controller.js';
import { CtlController } from './ctl.controller.js';
import { DashboardService } from './dashboard.service.js';
import { ExceptionService } from './exception.service.js';
import { KpiService } from './kpi.service.js';
import { type PeriodSoftClosed, ReportPackService } from './report-pack.service.js';

/**
 * CTL: control tower (spec §4.18). The exception register (M2), and in M4 the morning dashboard, KPI definitions and
 * the four scheduled report packs (AC-44). CTL reads other modules only through rpt views, so it imports none.
 */
@Module({
  controllers: [CtlController, CtlReportsController],
  providers: [ExceptionService, KpiService, DashboardService, ReportPackService],
  exports: [ExceptionService, KpiService, DashboardService, ReportPackService],
})
export class CtlModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(ExceptionService) private readonly ex: ExceptionService,
    @Inject(DashboardService) private readonly dashboard: DashboardService,
    @Inject(ReportPackService) private readonly packs: ReportPackService,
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
    // §7.9: morning dashboard snapshot daily 06:30 IST.
    this.scheduler.register({
      code: 'ctl.morning_snapshot',
      dailyAt: '06:30',
      run: async () => ({ scopes: await this.dashboard.snapshot() }),
    });
    // §7.9: packs at their schedules' cron times (daily sales 07:00; weekly packs Monday 07:00). Checked each minute.
    this.scheduler.register({
      code: 'ctl.report_packs',
      every: 60_000,
      run: async () => ({ runs: await this.packs.runDue() }),
    });
    // §7.9: the monthly P&L pack on period soft-close.
    this.bus.subscribe('fin.period.soft_closed', 'ctl.pnl_pack', async (e: OutboxEvent) => {
      await this.packs.onPeriodSoftClosed({
        ...(e.payload as Omit<PeriodSoftClosed, 'periodId'>),
        periodId: e.aggregateId,
      });
    });
  }
}
