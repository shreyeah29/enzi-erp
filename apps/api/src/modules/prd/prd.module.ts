import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { CtlModule } from '../ctl/index.js';
import { InvModule } from '../inv/index.js';
import { PimModule } from '../pim/index.js';
import { PoService, SrcModule } from '../src/index.js';
import { DelayService } from './delay.service.js';
import { MaterialSupplyService } from './material-supply.service.js';
import { PrdAdminController, PrdFieldController } from './prd.controller.js';
import { todayIst } from './prd.rules.js';
import { ProductionService } from './production.service.js';

/**
 * PRD: Production Tracking (spec §4.6). Milestones per approved PO, progress from factory reports (Back Office and
 * ENZI Field), delays with contract penalties and late_po exceptions (AC-15), material supply to factories.
 */
@Module({
  imports: [SrcModule, CtlModule, InvModule, PimModule],
  controllers: [PrdAdminController, PrdFieldController],
  providers: [ProductionService, DelayService, MaterialSupplyService],
  exports: [ProductionService, DelayService, MaterialSupplyService],
})
export class PrdModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(ProductionService) private readonly production: ProductionService,
    @Inject(PoService) private readonly pos: PoService,
  ) {}

  onModuleInit() {
    // §6.3: an approved PO gets its milestones planned back from the ex-factory date.
    this.bus.subscribe('src.po.approved', 'prd.start_tracking', async (e: OutboxEvent) => {
      await this.production.startTracking((e.payload.poId as string | undefined) ?? e.aggregateId);
    });
    // A new ex-factory date re-plans open milestones and re-checks lateness.
    this.bus.subscribe('src.po.amended', 'prd.replan', async (e: OutboxEvent) => {
      const after = (e.payload.after ?? {}) as { exFactoryDate?: string };
      if (after.exFactoryDate) await this.production.replan(e.aggregateId);
    });
    // A whole-PO cancellation (nothing shipped) stops tracking.
    this.bus.subscribe('src.po.cancelled', 'prd.cancel_tracking', async (e: OutboxEvent) => {
      if (!e.payload.balanceOnly) await this.production.cancelTracking(e.aggregateId);
    });
    // §4.6 (d): a passed final inspection completes the final-inspection milestone.
    this.bus.subscribe('qa.inspection.completed', 'prd.final_inspection', async (e: OutboxEvent) => {
      const p = e.payload as {
        result?: string;
        inspectionType?: string;
        poId?: string;
        poLines?: { poLineId?: string }[];
        lines?: { poLineId?: string }[];
        completedOn?: string;
      };
      if (p.result !== 'pass' || (p.inspectionType && p.inspectionType !== 'final')) return;
      const poIds = new Set<string>(p.poId ? [p.poId] : []);
      for (const l of [...(p.poLines ?? []), ...(p.lines ?? [])])
        if (l.poLineId) poIds.add(((await this.pos.line(l.poLineId)) as { poId: string }).poId);
      for (const poId of poIds)
        await this.production.completeByEvent(poId, 'final_inspection_passed', p.completedOn ?? todayIst());
    });

    // Daily: milestones past their planned date are flagged late.
    this.scheduler.register({
      code: 'prd.overdue_milestones',
      dailyAt: '06:30',
      run: async () => this.production.flagOverdue(),
    });
  }
}
