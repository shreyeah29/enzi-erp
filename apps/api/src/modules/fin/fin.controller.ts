import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { ApService } from './ap.service.js';
import { CloseService } from './close.service.js';
import * as S from './fin.schemas.js';
import { IntercompanyService } from './intercompany.service.js';
import { LedgerService } from './ledger.service.js';
import { PaymentRunService } from './payment-run.service.js';
import { PostingService } from './posting.service.js';
import { FinReportService } from './report.service.js';

const Reason = z.object({ reason: z.string().trim().min(3).max(300) });
const LeQuery = z.object({ legalEntityId: z.uuid() });
const OptLeQuery = z.object({ legalEntityId: z.uuid().optional() });

/** Back Office FIN (spec §8.2 FIN rows, base /api/v1/admin). */
@Controller('admin')
export class FinController {
  constructor(
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(PostingService) private readonly posting: PostingService,
    @Inject(ApService) private readonly ap: ApService,
    @Inject(PaymentRunService) private readonly runs: PaymentRunService,
    @Inject(IntercompanyService) private readonly ic: IntercompanyService,
    @Inject(CloseService) private readonly closing: CloseService,
    @Inject(FinReportService) private readonly reports: FinReportService,
  ) {}

  // ---------- chart of accounts, posting rules, bank accounts ----------
  @Get('accounts') @RequirePermission('fin.gl.view') accounts(@Query() q: unknown) {
    return this.ledger.accounts(parse(S.AccountListQuery, q).legalEntityId);
  }
  @Post('accounts') @RequirePermission('fin.gl.setup') createAccount(@Body() b: unknown) {
    return this.ledger.createAccount(parse(S.AccountIn, b));
  }
  @Post('accounts/seed') @RequirePermission('fin.gl.setup') seed(@Body() b: unknown) {
    return this.ledger.seedChart(parse(S.SeedCoaIn, b));
  }
  @Get('posting-rules') @RequirePermission('fin.gl.view') rules(@Query() q: unknown) {
    const v = parse(S.PostingRuleQuery, q);
    return this.posting.rules(v.legalEntityId, v.eventType);
  }
  @Post('posting-rules') @RequirePermission('fin.posting_rule.propose') proposeRule(@Body() b: unknown) {
    return this.posting.proposeRule(parse(S.PostingRuleIn, b));
  }
  @Get('bank-accounts') @RequirePermission('fin.ap.view') banks(@Query() q: unknown) {
    return this.runs.bankAccounts(parse(LeQuery, q).legalEntityId);
  }
  @Post('bank-accounts') @RequirePermission('fin.gl.setup') createBank(@Body() b: unknown) {
    return this.runs.createBankAccount(parse(S.BankAccountIn, b));
  }

  // ---------- journals ----------
  @Get('journals') @RequirePermission('fin.gl.view') journals(@Query() q: unknown) {
    return this.ledger.list(parse(S.JournalListQuery, q));
  }
  @Post('journals') @RequirePermission('fin.gl.manual') manual(@Body() b: unknown) {
    return this.ledger.createManual(parse(S.ManualJournalIn, b));
  }
  @Get('journals/:id') @RequirePermission('fin.gl.view') journal(@Param('id', ParseUUIDPipe) id: string) {
    return this.ledger.get(id);
  }
  @Post('journals/:id/reverse')
  @HttpCode(200)
  @RequirePermission('fin.gl.reverse')
  reverse(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.ledger.reverse(id, parse(S.ReverseIn, b));
  }
  @Get('unposted-events') @RequirePermission('fin.gl.view') unposted(@Query() q: unknown) {
    return this.posting.unposted(parse(OptLeQuery, q).legalEntityId);
  }
  @Post('unposted-events/:id/retry')
  @HttpCode(200)
  @RequirePermission('fin.unposted.manage')
  retry(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.posting.retry(id, parse(S.RetryIn, b ?? {}).postingDate);
  }
  @Post('unposted-events/:id/ignore')
  @HttpCode(200)
  @RequirePermission('fin.unposted.manage')
  ignore(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.posting.ignore(id, parse(Reason, b).reason);
  }

  // ---------- AP ----------
  @Get('supplier-invoices') @RequirePermission('fin.ap.view') invoices(@Query() q: unknown) {
    return this.ap.listInvoices(parse(S.ApListQuery, q));
  }
  @Post('supplier-invoices') @RequirePermission('fin.ap.create') createInvoice(@Body() b: unknown) {
    return this.ap.createInvoice(parse(S.SupplierInvoiceIn, b));
  }
  @Get('supplier-invoices/:id') @RequirePermission('fin.ap.view') invoice(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ap.getInvoice(id);
  }
  @Post('supplier-invoices/:id/approve')
  @HttpCode(200)
  @RequirePermission('fin.ap.approve')
  approveInvoice(@Param('id', ParseUUIDPipe) id: string) {
    return this.ap.approveInvoice(id);
  }
  @Post('supplier-invoices/:id/hold')
  @HttpCode(200)
  @RequirePermission('fin.ap.create', 'fin.ap.approve')
  hold(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.ap.setHold(id, parse(S.HoldIn, b));
  }
  @Post('supplier-invoices/:id/cancel')
  @HttpCode(200)
  @RequirePermission('fin.ap.create', 'fin.ap.approve')
  cancelInvoice(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.ap.cancelInvoice(id, parse(Reason, b).reason);
  }
  @Get('debit-notes') @RequirePermission('fin.ap.view') notes(@Query() q: unknown) {
    return this.ap.listDebitNotes(parse(S.ApListQuery, q));
  }
  @Post('debit-notes') @RequirePermission('fin.ap.create') createNote(@Body() b: unknown) {
    return this.ap.createDebitNote(parse(S.DebitNoteIn, b));
  }
  @Post('debit-notes/:id/approve')
  @HttpCode(200)
  @RequirePermission('fin.ap.approve')
  approveNote(@Param('id', ParseUUIDPipe) id: string) {
    return this.ap.approveDebitNote(id);
  }

  // ---------- payment runs ----------
  @Get('payment-runs') @RequirePermission('fin.ap.view') listRuns(@Query() q: unknown) {
    return this.runs.list(parse(S.ApListQuery, q));
  }
  @Post('payment-runs') @RequirePermission('fin.ap.create') createRun(@Body() b: unknown) {
    return this.runs.create(parse(S.PaymentRunIn, b));
  }
  @Get('payment-runs/:id') @RequirePermission('fin.ap.view') run(@Param('id', ParseUUIDPipe) id: string) {
    return this.runs.get(id);
  }
  @Post('payment-runs/:id/submit')
  @HttpCode(200)
  @RequirePermission('fin.ap.create')
  submitRun(@Param('id', ParseUUIDPipe) id: string) {
    return this.runs.submit(id);
  }
  @Post('payment-runs/:id/approve')
  @HttpCode(200)
  @RequirePermission('fin.payment.approve')
  approveRun(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.runs.decide(id, 'approve', parse(S.DecisionIn, b ?? {}).comment);
  }
  @Post('payment-runs/:id/reject')
  @HttpCode(200)
  @RequirePermission('fin.payment.approve')
  rejectRun(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.runs.decide(id, 'reject', parse(S.DecisionIn, b ?? {}).comment);
  }
  @Post('payment-runs/:id/export-bank-file')
  @HttpCode(200)
  @RequirePermission('fin.ap.create')
  exportRun(@Param('id', ParseUUIDPipe) id: string) {
    return this.runs.exportBankFile(id);
  }
  @Post('payment-runs/:id/confirm')
  @HttpCode(200)
  @RequirePermission('fin.ap.create')
  confirmRun(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.runs.confirm(id, parse(S.ConfirmRunIn, b));
  }
  @Post('payment-runs/:id/cancel')
  @HttpCode(200)
  @RequirePermission('fin.ap.create')
  cancelRun(@Param('id', ParseUUIDPipe) id: string) {
    return this.runs.cancel(id);
  }

  // ---------- intercompany, landed cost ----------
  @Get('intercompany-invoices') @RequirePermission('fin.ic.view') icList(@Query() q: unknown) {
    return this.ic.list(parse(OptLeQuery, q).legalEntityId);
  }
  @Post('intercompany-invoices') @RequirePermission('fin.ic.create') icCreate(@Body() b: unknown) {
    return this.ic.createInvoice(parse(S.IcInvoiceIn, b));
  }
  @Get('intercompany-invoices/:id') @RequirePermission('fin.ic.view') icGet(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ic.get(id);
  }
  @Post('landed-cost-postings') @RequirePermission('fin.landed_cost.post') landed(@Body() b: unknown) {
    return this.ic.postLandedCost(parse(S.LandedCostIn, b));
  }

  // ---------- close, FX, write-offs ----------
  @Get('fx-revaluations') @RequirePermission('fin.gl.view') revaluations(@Query() q: unknown) {
    return this.closing.revaluations(parse(LeQuery, q).legalEntityId);
  }
  @Post('fx-revaluations') @RequirePermission('fin.fx.revalue') revalue(@Body() b: unknown) {
    return this.closing.revalue(parse(S.RevalueIn, b));
  }
  @Get('fiscal-periods/:id/close-checklist')
  @RequirePermission('fin.gl.view')
  checklist(@Param('id', ParseUUIDPipe) id: string, @Query() q: unknown) {
    return this.closing.checklist(parse(LeQuery, q).legalEntityId, id);
  }
  @Post('fiscal-periods/:id/soft-close')
  @HttpCode(200)
  @RequirePermission('fin.period.close')
  softClose(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.closing.softClose(id, parse(S.PeriodActionIn, b));
  }
  @Post('fiscal-periods/:id/close')
  @HttpCode(200)
  @RequirePermission('fin.period.close')
  close(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.closing.close(id, parse(S.PeriodActionIn, b));
  }
  @Post('write-offs') @RequirePermission('fin.writeoff.request') writeOff(@Body() b: unknown) {
    return this.closing.requestWriteOff(parse(S.WriteOffIn, b));
  }
  @Get('write-offs/:id') @RequirePermission('fin.ap.view') getWriteOff(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.closing.writeOff(id);
  }

  // ---------- reports ----------
  @Get('reports/trial-balance') @RequirePermission('fin.report.view') tb(@Query() q: unknown) {
    return this.reports.trialBalance(parse(S.TrialBalanceQuery, q));
  }
  @Get('reports/gl-detail') @RequirePermission('fin.report.view') gl(@Query() q: unknown) {
    return this.reports.glDetail(parse(S.GlDetailQuery, q));
  }
  @Get('reports/ap-ageing') @RequirePermission('fin.report.view') ageing(@Query() q: unknown) {
    return this.reports.apAgeing(parse(S.AgeingQuery, q));
  }
}
