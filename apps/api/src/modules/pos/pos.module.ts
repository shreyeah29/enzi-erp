import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { EventBus, type OutboxEvent } from '../../platform/outbox/event-bus.js';
import { ApprovalService } from '../../platform/wf/approval.service.js';
import { CrmModule } from '../crm/index.js';
import { CtlModule } from '../ctl/index.js';
import { CloseService, FinModule } from '../fin/index.js';
import { InvModule } from '../inv/index.js';
import { PimModule } from '../pim/index.js';
import { RplModule } from '../rpl/index.js';
import { RtnModule, StoreCreditService } from '../rtn/index.js';
import { NoPriceFieldsInterceptor, PosAdminController, PosStoreController } from './pos.controller.js';
import { RegisterService } from './register.service.js';
import { SaleService, VOID_SUBJECT } from './sale.service.js';
import { SessionService } from './session.service.js';
import { STORE_CREDIT_PORT } from './store-credit.port.js';

/**
 * POS: Store Retail / ENZI Store backend (spec §4.11, §10). Registers on enrolled devices, sessions with blind-count
 * close (AC-29), online-only sales (AC-28) with no discount or price override (AC-27), returns and exchanges, receipts.
 * Registers the POS_SALE_VOID approval handler and the FIN close check `pos_sessions_reconciled`.
 * Store credit is a port implemented by RTN (`StoreCreditService`).
 */
@Module({
  imports: [CrmModule, CtlModule, FinModule, InvModule, PimModule, RplModule, RtnModule],
  controllers: [PosStoreController, PosAdminController],
  providers: [
    RegisterService,
    SessionService,
    SaleService,
    NoPriceFieldsInterceptor,
    // RTN owns the store-credit ledger and implements the port (`NoStoreCredit` remains for a build without RTN).
    { provide: STORE_CREDIT_PORT, useExisting: StoreCreditService },
  ],
  exports: [RegisterService, SessionService, SaleService, STORE_CREDIT_PORT],
})
export class PosModule implements OnModuleInit {
  constructor(
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(CloseService) private readonly close: CloseService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(SaleService) private readonly sales: SaleService,
    @Inject(EventBus) private readonly bus: EventBus,
  ) {}

  onModuleInit() {
    this.approvals.registerHandler(VOID_SUBJECT, {
      onApproved: (o) => this.sales.onVoidDecided(o, true),
      onRejected: (o) => this.sales.onVoidDecided(o, false),
    });
    this.close.registerCheck('pos_sessions_reconciled', 'All POS sessions are reconciled', (le, period) =>
      this.sessions.closeCheck(le, period),
    );
    // FIN registered the sale's invoice / credit note: keep the back-link on the sale.
    this.bus.subscribe('fin.tax_document.issued', 'pos.link_tax_document', async (e: OutboxEvent) => {
      const p = e.payload as {
        taxDocumentId?: string;
        sourceType?: string;
        sourceId?: string;
        docKind?: string;
      };
      if (p.sourceType === 'pos.sale' && p.sourceId && p.taxDocumentId)
        await this.sales.linkTaxDocument(p.sourceId, p.taxDocumentId, p.docKind ?? '');
    });
  }
}
