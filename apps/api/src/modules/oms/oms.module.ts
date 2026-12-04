import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { CrmModule } from '../crm/index.js';
import { CtlModule } from '../ctl/index.js';
import { InvModule } from '../inv/index.js';
import { PimModule } from '../pim/index.js';
import { WmsModule } from '../wms/index.js';
import { CatalogueService } from './catalogue.service.js';
import { CustomerSession } from './customer-session.js';
import { FulfilmentService } from './fulfilment.service.js';
import { CommerceController, OmsAdminController, OmsWebhookController } from './oms.controller.js';
import { IST_DATE } from './oms-rules.js';
import { OrderCore } from './order-core.service.js';
import { OrderService } from './order.service.js';
import { COURIER, FakeCourier, FakePaymentGateway, PAYMENT_GATEWAY } from './ports.js';
import { WebhookInbox } from './webhook-inbox.service.js';

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

/**
 * OMS: Online Commerce & Orders (spec §4.12). The Commerce API for the storefront, online orders from checkout to
 * delivery, payment through PaymentGatewayPort and couriers through CourierPort (both local adapters until OD-22 and
 * OD-24 are decided). Warehouse work runs in WMS; OMS follows it through WMS events.
 */
@Module({
  imports: [PimModule, InvModule, CrmModule, CtlModule, WmsModule],
  controllers: [CommerceController, OmsAdminController, OmsWebhookController],
  providers: [
    CustomerSession,
    CatalogueService,
    OrderCore,
    FulfilmentService,
    OrderService,
    WebhookInbox,
    // [ASM OD-22] Payment gateway not chosen: a local gateway adapter sits behind the port.
    { provide: PAYMENT_GATEWAY, useClass: FakePaymentGateway },
    // [ASM OD-24] Courier aggregator not chosen: a local courier adapter sits behind the port.
    { provide: COURIER, useClass: FakeCourier },
  ],
  exports: [OrderService, FulfilmentService, CatalogueService, CustomerSession, PAYMENT_GATEWAY, COURIER],
})
export class OmsModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(OrderService) private readonly orders: OrderService,
    @Inject(FulfilmentService) private readonly fulfilments: FulfilmentService,
  ) {}

  onModuleInit() {
    // §6.8 payment-timeout race: unpaid orders past the window ask the gateway once more, then fail.
    this.scheduler.register({
      code: 'oms.payment_timeout',
      every: 5 * 60_000,
      run: async () => ({ expired: await this.orders.expireUnpaid() }),
    });

    this.bus.subscribe('wms.pick_list.completed', 'oms.picked', async (e: OutboxEvent) => {
      const p = e.payload;
      if (p.purpose !== 'online') return;
      await this.fulfilments.onPickListCompleted(e.aggregateId, str(p.sourceType), str(p.sourceId));
    });
    this.bus.subscribe('wms.package.dispatched', 'oms.dispatched', async (e: OutboxEvent) => {
      const id = str(e.payload.fulfilmentId);
      if (id) await this.fulfilments.onDispatched(id, IST_DATE(new Date(e.occurredAt)));
    });
    this.bus.subscribe('wms.receipt.completed', 'oms.rto_received', async (e: OutboxEvent) => {
      const id = str(e.payload.sourceId);
      if (e.payload.sourceType === 'rto' && id) await this.fulfilments.onRtoReceived(id, e.aggregateId);
    });
    this.bus.subscribe('fin.tax_document.issued', 'oms.link_tax_document', async (e: OutboxEvent) => {
      const id = str(e.payload.sourceId);
      const doc = str(e.payload.taxDocumentId);
      if (e.payload.sourceType === 'om.fulfilment' && e.payload.docKind === 'tax_invoice' && id && doc)
        await this.fulfilments.linkTaxDocument(id, doc);
    });
  }
}
