import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { CtlModule } from '../ctl/index.js';
import { FinModule, IntercompanyService } from '../fin/index.js';
import { InvModule } from '../inv/index.js';
import { PimModule } from '../pim/index.js';
import { SrcModule } from '../src/index.js';
import { CustomsService } from './customs.service.js';
import { DiscrepancyService } from './discrepancy.service.js';
import { LandedCostService } from './landed-cost.service.js';
import { LgxController } from './lgx.controller.js';
import { CUSTOMS_BROKER_PORT, FORWARDER_PORT, ManualCustomsBroker, ManualForwarder } from './ports.js';
import { ShipmentService } from './shipment.service.js';

interface ClearedPayload {
  shipmentId: string;
  clearedOn: string;
  sellerEntityId: string;
  buyerEntityId: string;
  destinationLocationId: string;
  currency: string;
  transferPrice: { markupPct: string };
  billOfEntry: {
    bcdAmount: string;
    swsAmount: string;
    igstAmount: string;
    otherDutyAmount: string;
    igstRecoverable: boolean;
  };
  lines: { skuId: string; qty: number; unitCost: string }[];
}

interface LandedCostPayload {
  shipmentId: string;
  legalEntityId: string;
  locationId: string;
  postingDate: string;
  postingId: string;
  adjustment: boolean;
  currency: string;
  total: string;
  freightAmount: string;
  dutyAmount: string;
  otherAmount: string;
  skus?: { amountToCogs?: string }[];
}

/**
 * LGX: Logistics & Import (spec §4.7). Shipments, documents, tracking, customs entry and ownership transfer, landed
 * cost and discrepancies. Forwarder and customs broker sit behind ports with manual adapters (§9, I14).
 */
@Module({
  imports: [CtlModule, FinModule, InvModule, PimModule, SrcModule],
  controllers: [LgxController],
  providers: [
    ShipmentService,
    CustomsService,
    LandedCostService,
    DiscrepancyService,
    { provide: FORWARDER_PORT, useClass: ManualForwarder },
    { provide: CUSTOMS_BROKER_PORT, useClass: ManualCustomsBroker },
  ],
  exports: [ShipmentService, CustomsService, LandedCostService, DiscrepancyService],
})
export class LgxModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(ShipmentService) private readonly shipments: ShipmentService,
    @Inject(IntercompanyService) private readonly intercompany: IntercompanyService,
  ) {}

  onModuleInit() {
    // §7.9: late shipment detection, daily 05:00.
    this.scheduler.register({
      code: 'lgx.late_shipments',
      dailyAt: '05:00',
      run: async () => this.shipments.flagLate(),
    });

    // §6.4: WMS receives against the shipment and raises the receipt discrepancies; LGX keeps the shipment view.
    this.bus.subscribe('wms.receipt.completed', 'lgx.record_received', async (e: OutboxEvent) => {
      const p = e.payload as { sourceType?: string; sourceId?: string; lines?: [] };
      if (p.sourceType !== 'shipment' || !p.sourceId) return;
      await this.shipments.onWmsReceiptCompleted({
        receiptId: e.aggregateId,
        shipmentId: p.sourceId,
        lines: p.lines ?? [],
      });
    });
    this.bus.subscribe('wms.discrepancy.raised', 'lgx.receipt_discrepancy', async (e: OutboxEvent) => {
      const p = e.payload as {
        sourceType?: string;
        sourceId?: string;
        poLineId?: string | null;
        skuId?: string | null;
        type: 'short' | 'damaged' | 'excess';
        qty: string;
        exceptionId?: string | null;
      };
      if (p.sourceType !== 'shipment' || !p.sourceId) return;
      await this.shipments.onWmsDiscrepancy({ ...p, discrepancyId: e.aggregateId, shipmentId: p.sourceId });
    });

    // AC-19: the intercompany invoice SG -> IN at the transfer price (FIN; idempotent per shipment).
    this.bus.subscribe('lgx.shipment.cleared', 'lgx.fin_intercompany_invoice', async (e: OutboxEvent) => {
      const p = e.payload as unknown as ClearedPayload;
      await this.intercompany.createInvoice({
        sellerEntityId: p.sellerEntityId,
        buyerEntityId: p.buyerEntityId,
        shipmentId: p.shipmentId,
        invoiceDate: p.clearedOn,
        currency: p.currency,
        markupPct: p.transferPrice.markupPct,
        lines: p.lines.map((l) => ({ skuId: l.skuId, qty: String(l.qty), unitCost: l.unitCost })),
      });
    });
    // Duty accrual at clearance; FIN reverses it when the final landed cost posts.
    this.bus.subscribe('lgx.shipment.cleared', 'lgx.fin_duty_accrual', async (e: OutboxEvent) => {
      const p = e.payload as unknown as ClearedPayload;
      const b = p.billOfEntry;
      const duty = Decimal.sum([
        b.bcdAmount,
        b.swsAmount,
        b.otherDutyAmount,
        b.igstRecoverable ? '0' : b.igstAmount,
      ]);
      if (!duty.gt(0)) return;
      await this.intercompany.postLandedCost({
        legalEntityId: p.buyerEntityId,
        shipmentId: p.shipmentId,
        kind: 'accrual',
        postingDate: p.clearedOn,
        freightAmount: '0',
        dutyAmount: duty.toFixed(4),
        otherAmount: '0',
        locationId: p.destinationLocationId,
      });
    });
    // AC-20: capitalise the finalised landed cost (FIN). A late charge after finalisation (`adjustment: true`) posts
    // a FIN adjustment per LGX posting: the share INV put on goods already sold goes to COGS, the rest to inventory.
    this.bus.subscribe('lgx.landed_cost.posted', 'lgx.fin_landed_cost', async (e: OutboxEvent) => {
      const p = e.payload as unknown as LandedCostPayload;
      if (!Decimal.of(p.total).gt(0)) return;
      await this.intercompany.postLandedCost({
        legalEntityId: p.legalEntityId,
        shipmentId: p.shipmentId,
        kind: p.adjustment ? 'adjustment' : 'final',
        sourcePostingId: p.adjustment ? p.postingId : undefined,
        cogsAmount: p.adjustment
          ? Decimal.sum((p.skus ?? []).map((s) => s.amountToCogs ?? '0')).toFixed(4)
          : '0',
        postingDate: p.postingDate,
        currency: p.currency,
        freightAmount: p.freightAmount,
        dutyAmount: p.dutyAmount,
        otherAmount: p.otherAmount,
        locationId: p.locationId,
      });
    });
  }
}
