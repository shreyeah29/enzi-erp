import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { EventBus } from '../../platform/outbox/event-bus.js';
import { ApprovalService } from '../../platform/wf/approval.service.js';
import { ApService } from './ap.service.js';
import { CloseService, WRITE_OFF_SUBJECT } from './close.service.js';
import { AccountingExportService } from './accounting-export.service.js';
import { FinController } from './fin.controller.js';
import { FinTaxController } from './fin-tax.controller.js';
import { GstComplianceService } from './gst-compliance.service.js';
import { GST_PROVIDER, SandboxGstProvider } from './gst-provider.port.js';
import { Gstr1Service } from './gstr1.service.js';
import { IntercompanyService } from './intercompany.service.js';
import { JOURNAL_SUBJECT, LedgerService } from './ledger.service.js';
import { PaymentRunService, RUN_SUBJECT } from './payment-run.service.js';
import { POSTING_RULE_SUBJECT, PostingService } from './posting.service.js';
import { FinReportService } from './report.service.js';
import { SettlementService } from './settlement.service.js';
import { SupplierDirectory } from './supplier-directory.js';
import { TaxConfigController } from './tax-config.controller.js';
import { TaxConfigService } from './tax-config.service.js';
import { TaxDocumentService } from './tax-document.service.js';

interface SessionReconciled {
  sessionId: string;
  sessionNo: string;
  locationId: string;
  legalEntityId: string;
  businessDate: string;
  counts: { tenderType: string; difference: string }[];
}

/** Tenders whose session differences post to cash over / short (store credit and points are system-only, §6.13). */
const COUNTED_TENDERS = new Set(['cash', 'card', 'upi']);

interface ExpenseClaimApproved {
  claimNo?: string;
  legalEntityId?: string;
  claimDate?: string;
  totalBase?: string;
  baseCurrency?: string;
}

/**
 * FIN: Finance & Tax (spec §4.16). Tax masters (M1) plus the M3 ledger: chart of accounts, posting rules and journals,
 * AP with payment runs and realised FX, month-end revaluation, intercompany invoices, landed-cost postings, write-offs,
 * the period-close checklist and reports. M4: GST tax documents for POS sales and returns, online shipments and
 * inter-GSTIN transfers with their journals; the GST provider queue (IRN, e-way bill) and the transfer dispatch guard;
 * settlements; POS session differences; the accounting export.
 */
@Module({
  controllers: [TaxConfigController, FinController, FinTaxController],
  providers: [
    TaxConfigService,
    LedgerService,
    PostingService,
    ApService,
    PaymentRunService,
    IntercompanyService,
    CloseService,
    FinReportService,
    SupplierDirectory,
    TaxDocumentService,
    GstComplianceService,
    SettlementService,
    AccountingExportService,
    Gstr1Service,
    // [ASM OD-30] No GST provider is chosen: the sandbox adapter generates fake IRNs and e-way bill numbers.
    { provide: GST_PROVIDER, useFactory: () => new SandboxGstProvider() },
  ],
  exports: [
    TaxConfigService,
    LedgerService,
    PostingService,
    ApService,
    PaymentRunService,
    IntercompanyService,
    CloseService,
    TaxDocumentService,
    GstComplianceService,
    SettlementService,
    GST_PROVIDER,
  ],
})
export class FinModule implements OnModuleInit {
  constructor(
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(Scheduler) private readonly scheduler: Scheduler,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(PostingService) private readonly posting: PostingService,
    @Inject(PaymentRunService) private readonly runs: PaymentRunService,
    @Inject(CloseService) private readonly closing: CloseService,
    @Inject(TaxDocumentService) private readonly taxDocs: TaxDocumentService,
    @Inject(GstComplianceService) private readonly gst: GstComplianceService,
    @Inject(SettlementService) private readonly settlements: SettlementService,
    @Inject(EventBus) private readonly bus: EventBus,
  ) {}

  onModuleInit() {
    this.approvals.registerHandler(JOURNAL_SUBJECT, {
      onApproved: (o) => this.ledger.onManualDecided(o, true),
      onRejected: (o) => this.ledger.onManualDecided(o, false),
    });
    this.approvals.registerHandler(POSTING_RULE_SUBJECT, {
      onApproved: (o) => this.posting.onRuleDecided(o, true),
      onRejected: (o) => this.posting.onRuleDecided(o, false),
    });
    this.approvals.registerHandler(RUN_SUBJECT, {
      onApproved: (o) => this.runs.onDecided(o, true),
      onRejected: (o) => this.runs.onDecided(o, false),
    });
    this.approvals.registerHandler(WRITE_OFF_SUBJECT, {
      onApproved: (o) => this.closing.onWriteOffDecided(o, true),
      onRejected: (o) => this.closing.onWriteOffDecided(o, false),
    });

    // HR expense claims (§8.4): Dr travel and employee expenses, Cr employee reimbursements payable.
    this.posting.subscribe('hr.expense_claim.approved', (e) => {
      const p = e.payload as ExpenseClaimApproved;
      if (!p.legalEntityId || !p.claimDate || !p.totalBase) return null;
      return {
        legalEntityId: p.legalEntityId,
        date: p.claimDate,
        currency: p.baseCurrency,
        amounts: { employee_expense: p.totalBase, employee_payable: p.totalBase },
        sourceType: 'hr.expense_claim',
        sourceId: e.aggregateId,
        narration: `Expense claim ${p.claimNo ?? e.aggregateId}`,
      };
    });

    // ---------- M4: sales tax documents and their journals (§6.7, §6.8) ----------
    this.posting.subscribe('pos.sale.completed', (e) => this.taxDocs.fromPosSale(e));
    this.posting.subscribe('pos.return.completed', (e) => this.taxDocs.fromPosReturn(e));
    this.bus.subscribe('pos.sale.voided', 'fin.tax_document', (e) => this.taxDocs.onPosVoided(e));
    this.posting.subscribe('om.order.paid', (e) => this.taxDocs.fromOrderPaid(e));
    this.posting.subscribe('om.fulfilment.shipped', (e) => this.taxDocs.fromShipment(e));
    this.posting.subscribe('inv.transfer.dispatched', (e) => this.taxDocs.fromTransfer(e));
    // COGS reversal for online returns and RTO parcels back on stock; advance release on cancellation refunds.
    this.posting.subscribe('rtn.return.completed', (e) => this.taxDocs.fromOnlineReturn(e));
    this.posting.subscribe('om.fulfilment.rto_received', (e) => this.taxDocs.fromRto(e));
    this.posting.subscribe('om.order_line.cancelled', (e) => this.taxDocs.fromOrderCancelled(e));

    // §6.13 step 5: after HO reconciliation, session differences post to cash over / short.
    // [ASM] Dated on the session's business date; card / UPI differences post against their clearing accounts.
    this.posting.subscribe('pos.session.reconciled', (e) => {
      const p = e.payload as unknown as SessionReconciled;
      const amounts: Record<string, string> = {};
      let total = 0;
      for (const c of p.counts ?? []) {
        if (!COUNTED_TENDERS.has(c.tenderType) || Number(c.difference) === 0) continue;
        amounts[`tender_${c.tenderType}`] = c.difference;
        total += Math.round(Number(c.difference) * 10_000);
      }
      if (!Object.keys(amounts).length) return null;
      amounts.cash_over_short = (-total / 10_000).toFixed(4);
      return {
        legalEntityId: p.legalEntityId,
        date: p.businessDate,
        amounts,
        dimensions: { locationId: p.locationId, channel: 'store' },
        sourceType: 'pos.session',
        sourceId: p.sessionId,
        narration: `Session ${p.sessionNo} cash differences`,
      };
    });

    this.closing.registerCheck('settlements_matched', 'Settlement batches are matched', (le, period) =>
      this.settlements.closeCheck(le, period),
    );

    // I7: the e-way bill dispatch guard (GstComplianceService.assertDispatchAllowed) is registered by InvModule with
    // TransferService.registerDispatchGuard: FIN cannot depend on INV (INV -> PIM -> FIN already form a chain).
    this.scheduler.register({
      code: 'fin.gst_provider_queue',
      every: 60_000,
      run: async () => this.gst.processQueue(),
    });

    this.scheduler.register({
      code: 'fin.unposted_retry',
      every: 15 * 60_000,
      run: async () => ({ posted: await this.posting.retryUnposted() }),
    });
    // [ASM] Revaluation runs automatically on days 1-3 for the previous month; Finance can also run it at close.
    this.scheduler.register({
      code: 'fin.fx_revaluation',
      dailyAt: '03:00',
      run: async () => {
        const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
        if (Number(today.slice(8, 10)) > 3) return { skipped: true };
        return { revalued: await this.closing.revalueDue(today) };
      },
    });
  }
}
