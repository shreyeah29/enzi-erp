import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { EventBus } from '../../platform/outbox/event-bus.js';
import { CrmModule } from '../crm/index.js';
import { CtlModule } from '../ctl/index.js';
import { CaseService } from './case.service.js';
import { CsController } from './cs.controller.js';

/**
 * CS: Customer Service (spec §4.15). Case queue for the dedicated customer service person: manual cases (phone, email,
 * WhatsApp copied in), negative reviews entered manually (OD-48) that raise a CTL `negative_review` exception, and
 * system cases from `om.fulfilment.delivery_failed` / `om.fulfilment.rto_received`. Registers the SLA breach job.
 */
@Module({
  imports: [CrmModule, CtlModule],
  controllers: [CsController],
  providers: [CaseService],
  exports: [CaseService],
})
export class CsModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(CaseService) private readonly cases: CaseService,
  ) {}

  onModuleInit() {
    this.scheduler.register({
      code: 'cs.case_sla_breach',
      every: 15 * 60_000,
      run: async () => ({ breached: await this.cases.flagSlaBreaches() }),
    });

    // §6.15: a negative review becomes an owned exception with a deadline.
    this.bus.subscribe('cs.case.opened', 'cs.negative_review_exception', async (e) => {
      if (e.payload.caseType === 'negative_review') await this.cases.raiseReviewException(e.aggregateId);
    });
    // §4.15 (b): automatic cases from failed-delivery and RTO events (OMS publishes them; payload read defensively).
    this.bus.subscribe('om.fulfilment.delivery_failed', 'cs.delivery_case', async (e) => {
      await this.cases.onFulfilmentEvent('delivery_failed', e.aggregateId, e.payload);
    });
    this.bus.subscribe('om.fulfilment.rto_received', 'cs.delivery_case', async (e) => {
      await this.cases.onFulfilmentEvent('rto_received', e.aggregateId, e.payload);
    });
  }
}
