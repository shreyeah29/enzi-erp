import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Scheduler } from '../../platform/jobs/scheduler.js';
import { ApprovalService } from '../../platform/wf/approval.service.js';
import { ApService } from './ap.service.js';
import { CloseService, WRITE_OFF_SUBJECT } from './close.service.js';
import { FinController } from './fin.controller.js';
import { IntercompanyService } from './intercompany.service.js';
import { JOURNAL_SUBJECT, LedgerService } from './ledger.service.js';
import { PaymentRunService, RUN_SUBJECT } from './payment-run.service.js';
import { POSTING_RULE_SUBJECT, PostingService } from './posting.service.js';
import { FinReportService } from './report.service.js';
import { SupplierDirectory } from './supplier-directory.js';
import { TaxConfigController } from './tax-config.controller.js';
import { TaxConfigService } from './tax-config.service.js';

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
 * the period-close checklist and reports.
 */
@Module({
  controllers: [TaxConfigController, FinController],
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
  ],
  exports: [
    TaxConfigService,
    LedgerService,
    PostingService,
    ApService,
    PaymentRunService,
    IntercompanyService,
    CloseService,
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
        const today = new Date().toISOString().slice(0, 10);
        if (Number(today.slice(8, 10)) > 3) return { skipped: true };
        return { revalued: await this.closing.revalueDue(today) };
      },
    });
  }
}
