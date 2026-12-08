import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { ReencryptService } from '../../platform/iam/reencrypt.service.js';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { ApprovalService } from '../../platform/wf/approval.service.js';
import { DevModule, DevService } from '../dev/index.js';
import { PimModule, StyleService } from '../pim/index.js';
import { ContractService } from './contract.service.js';
import { PO_SUBJECT, PoService, REVISION_SUBJECT } from './po.service.js';
import { SrcController } from './src.controller.js';
import { BANK_SUBJECT, SupplierService } from './supplier.service.js';

interface QtyLine {
  poLineId?: string;
  qty?: string | number;
}

/** Lines from a QA / LGX event: either `{poLineId, qty}` or `{lines: [{poLineId, qty}]}` (spec §8.4). */
function eventLines(p: Record<string, unknown>): { poLineId: string; qty: string }[] {
  const raw = (Array.isArray(p.lines) ? (p.lines as QtyLine[]) : [p as QtyLine]).filter(
    (l) => l.poLineId && l.qty !== undefined,
  );
  return raw.map((l) => ({ poLineId: l.poLineId!, qty: String(l.qty) }));
}

/** SRC: Sourcing & Purchasing (spec §4.4). Suppliers, payment terms, contracts and purchase orders. */
@Module({
  imports: [PimModule, DevModule],
  controllers: [SrcController],
  providers: [SupplierService, ContractService, PoService],
  exports: [SupplierService, ContractService, PoService],
})
export class SrcModule implements OnModuleInit {
  constructor(
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(ReencryptService) private readonly reencrypt: ReencryptService,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(SupplierService) private readonly suppliers: SupplierService,
    @Inject(ContractService) private readonly contracts: ContractService,
    @Inject(PoService) private readonly pos: PoService,
    @Inject(DevService) private readonly dev: DevService,
    @Inject(StyleService) private readonly styles: StyleService,
  ) {}

  onModuleInit() {
    // §13.3 key rotation: supplier bank details (plt.reencrypt).
    this.reencrypt.register({
      table: 'src.supplier_bank_account',
      columns: ['account_no_enc', 'iban_enc'],
      storage: 'text',
    });
    // PO lines record the style's released tech pack (spec §4.4); DEV owns tech packs.
    this.pos.registerTechPackResolver(async (styleColourId) => {
      const sc = await this.styles.styleColour(styleColourId);
      const tp = await this.dev.releasedTechPack(sc.styleId);
      return tp ? { techPackId: tp.id } : null;
    });
    this.approvals.registerHandler(PO_SUBJECT, {
      snapshotSubject: (id) => this.pos.approvalState(id), // M5
      onApproved: (o) => this.pos.onPoApproved(o),
      onRejected: (o) => this.pos.onPoRejected(o),
    });
    this.approvals.registerHandler(REVISION_SUBJECT, {
      snapshotSubject: (id) => this.pos.revisionApprovalState(id), // M5
      onApproved: (o) => this.pos.onRevisionApproved(o),
      onRejected: (o) => this.pos.onRevisionRejected(o),
    });
    this.approvals.registerHandler(BANK_SUBJECT, {
      snapshotSubject: (id) => this.suppliers.bankApprovalState(id), // M5
      onApproved: (o) => this.suppliers.onBankApproved(o),
      onRejected: (o) => this.suppliers.onBankRejected(o),
    });

    // AC-09: daily reminder 60 days before a contract ends; also expires contracts past their end date.
    this.scheduler.register({
      code: 'src.contract_expiry_reminder',
      dailyAt: '07:00',
      run: async () => this.contracts.sendExpiryReminders(),
    });

    // QA releases quantity per PO line after a passed final inspection (§6.3).
    this.bus.subscribe('qa.lot.released', 'src.record_released', async (e: OutboxEvent) => {
      const sourceId = (e.payload.lotId as string | undefined) ?? e.id;
      for (const l of eventLines(e.payload))
        await this.pos.recordReleased(l.poLineId, l.qty, { type: 'qa.lot', id: sourceId });
    });
    // LGX shipment departure updates shipped quantities (AC-14 is checked again here).
    this.bus.subscribe('lgx.shipment.departed', 'src.record_shipped', async (e: OutboxEvent) => {
      const sourceId = (e.payload.shipmentId as string | undefined) ?? e.aggregateId;
      for (const l of eventLines(e.payload))
        await this.pos.recordShipped(l.poLineId, l.qty, { type: 'lgx.shipment', id: sourceId });
    });
  }
}
