import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { CrmModule } from '../crm/index.js';
import { CsModule } from '../cs/index.js';
import { InvModule } from '../inv/index.js';
import { OmsModule } from '../oms/index.js';
import { WmsModule } from '../wms/index.js';
import { FakeReversePickup, REVERSE_PICKUP } from './ports.js';
import { ReturnService } from './return.service.js';
import { RtnAdminController, RtnCommerceController } from './rtn.controller.js';
import { StoreCreditService } from './store-credit.service.js';

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

/**
 * RTN: Returns, Exchanges & Store Credit (spec §4.13). Online returns and exchanges (W9), store returns recorded from
 * POS, and the store-credit ledger, which POS uses as its `STORE_CREDIT_PORT` (POS imports this module and binds
 * `StoreCreditService`). Subscribes to `pos.return.completed`, `om.order_line.cancelled` and `wms.receipt.completed`
 * (`customer_return`); runs the store-credit expiry job (OD-42).
 */
@Module({
  imports: [CrmModule, CsModule, InvModule, OmsModule, WmsModule],
  controllers: [RtnAdminController, RtnCommerceController],
  providers: [
    StoreCreditService,
    ReturnService,
    // [ASM OD-24] Reverse-pickup courier not chosen: a local adapter sits behind the port.
    { provide: REVERSE_PICKUP, useClass: FakeReversePickup },
  ],
  exports: [StoreCreditService, ReturnService, REVERSE_PICKUP],
})
export class RtnModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(ReturnService) private readonly returns: ReturnService,
    @Inject(StoreCreditService) private readonly credit: StoreCreditService,
  ) {}

  onModuleInit() {
    this.scheduler.register({
      code: 'rtn.store_credit_expiry',
      dailyAt: '00:45',
      run: async () => ({ expired: await this.credit.expire() }),
    });
    this.bus.subscribe('pos.return.completed', 'rtn.store_return', async (e: OutboxEvent) => {
      await this.returns.onPosReturn(e.aggregateId, e.payload);
    });
    this.bus.subscribe('om.order_line.cancelled', 'rtn.cancellation_credit', async (e: OutboxEvent) => {
      await this.returns.onOrderCancelled(e.payload);
    });
    // An RTO parcel back at the warehouse is refunded per policy (OD-09) on the same cancellation record; the refund
    // travels on the RTO event (its lines are returned, not cancelled). Idempotent per OMS cancellation.
    this.bus.subscribe('om.fulfilment.rto_received', 'rtn.rto_credit', async (e: OutboxEvent) => {
      await this.returns.onOrderCancelled(e.payload);
    });
    this.bus.subscribe('wms.receipt.completed', 'rtn.return_received', async (e: OutboxEvent) => {
      const id = str(e.payload.sourceId);
      if (e.payload.sourceType === 'customer_return' && id)
        await this.returns.onReceiptCompleted(id, e.aggregateId);
    });
  }
}
