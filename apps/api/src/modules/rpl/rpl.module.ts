import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { EventBus } from '../../platform/outbox/event-bus.js';
import { InvModule } from '../inv/index.js';
import { PimModule } from '../pim/index.js';
import { AllocationPlanService } from './allocation-plan.service.js';
import { NormService } from './norm.service.js';
import { ReplenishmentRunService } from './replenishment-run.service.js';
import { RplController } from './rpl.controller.js';
import {
  SALES_HISTORY_PORT,
  type SalesHistoryPort,
  salesFromEvent,
  TableSalesHistory,
} from './sales-history.port.js';
import { SimilarItemService } from './similar-item.service.js';

/**
 * RPL: Replenishment & Allocation (spec §4.10). Stock norms, opening allocation plans, scheduled replenishment runs
 * with best-seller-first allocation, and similar-item suggestions. Quantities come from INV; approved plans and runs
 * become INV transfer orders.
 */
@Module({
  imports: [PimModule, InvModule],
  controllers: [RplController],
  providers: [
    NormService,
    AllocationPlanService,
    ReplenishmentRunService,
    SimilarItemService,
    { provide: SALES_HISTORY_PORT, useClass: TableSalesHistory },
  ],
  exports: [SimilarItemService, ReplenishmentRunService, SALES_HISTORY_PORT],
})
export class RplModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(ReplenishmentRunService) private readonly runs: ReplenishmentRunService,
    @Inject(SALES_HISTORY_PORT) private readonly sales: SalesHistoryPort,
  ) {}

  onModuleInit() {
    // §7.9: Mon and Thu 06:00 IST by default; the days are configurable in rpl.setting `run_days` (DQ 9.3).
    this.scheduler.register({
      code: 'rpl.replenishment_run',
      dailyAt: '06:00',
      run: async () => this.runs.scheduledRun(),
    });
    // Sales velocity for best-seller ranking (DQ 9.2). [ASM] The producers (POS, OMS, RTN) are not built yet; the
    // payload mapping is in salesFromEvent. Online sales count at the fulfilment location.
    const feed = (type: string, sign: 1 | -1) =>
      this.bus.subscribe(type, 'rpl.sales_history', async (e) => {
        await this.sales.record(salesFromEvent(e, sign));
      });
    feed('pos.sale.completed', 1);
    feed('om.fulfilment.shipped', 1);
    feed('rtn.return.completed', -1);
  }
}
