import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { AccountingExportService } from './accounting-export.service.js';
import * as S from './fin.schemas.js';
import { GstComplianceService } from './gst-compliance.service.js';
import { Gstr1Service } from './gstr1.service.js';
import { SettlementService } from './settlement.service.js';
import { TaxDocumentService } from './tax-document.service.js';

const LeQuery = z.object({ legalEntityId: z.uuid() });

/**
 * Back Office FIN, M4 (spec §8.2 FIN row "/tax-documents, /einvoices, /eway-bills, /settlements"; I11 export).
 * Base /api/v1/admin.
 */
@Controller('admin')
export class FinTaxController {
  constructor(
    @Inject(TaxDocumentService) private readonly docs: TaxDocumentService,
    @Inject(GstComplianceService) private readonly gst: GstComplianceService,
    @Inject(SettlementService) private readonly settlements: SettlementService,
    @Inject(AccountingExportService) private readonly exports: AccountingExportService,
    @Inject(Gstr1Service) private readonly gstr1: Gstr1Service,
  ) {}

  // ---------- GSTR-1 export (§8.2 FIN `tax/gstr1-export?period=`) ----------
  @Post('tax/gstr1-export')
  @RequirePermission('fin.tax.manage')
  gstr1Export(@Query() q: unknown, @Body() b: unknown) {
    return this.gstr1.export(
      parse(S.Gstr1ExportIn, { ...(q as object), ...((b as object | undefined) ?? {}) }),
    );
  }
  @Get('tax/gst-returns') @RequirePermission('fin.tax.view') gstReturns(@Query() q: unknown) {
    return this.gstr1.list(parse(z.object({ taxRegistrationId: z.uuid() }), q).taxRegistrationId);
  }

  // ---------- tax documents and GST provider records ----------
  @Get('tax-documents') @RequirePermission('fin.tax.view') list(@Query() q: unknown) {
    return this.docs.list(parse(S.TaxDocumentListQuery, q));
  }
  @Get('tax-documents/:id') @RequirePermission('fin.tax.view') get(@Param('id', ParseUUIDPipe) id: string) {
    return this.docs.get(id);
  }
  @Post('tax-documents/:id/einvoice')
  @HttpCode(200)
  @RequirePermission('fin.tax.manage')
  einvoice(@Param('id', ParseUUIDPipe) id: string) {
    return this.gst.requestEinvoice(id);
  }
  @Get('einvoices') @RequirePermission('fin.tax.view') einvoices(@Query() q: unknown) {
    return this.gst.einvoices(parse(S.GstRecordQuery, q));
  }
  @Get('eway-bills') @RequirePermission('fin.tax.view') ewayBills(@Query() q: unknown) {
    return this.gst.ewayBills(parse(S.GstRecordQuery, q));
  }
  @Post('eway-bills') @RequirePermission('fin.eway.request') requestEway(@Body() b: unknown) {
    return this.gst.requestEwayBill(parse(S.EwayBillIn, b));
  }
  @Post('eway-bills/:id/retry')
  @HttpCode(200)
  @RequirePermission('fin.tax.manage')
  retryEway(@Param('id', ParseUUIDPipe) id: string) {
    return this.gst.retryEwayBill(id);
  }

  // ---------- settlements ----------
  @Get('settlements') @RequirePermission('fin.settlement.view') settlementList(@Query() q: unknown) {
    return this.settlements.list(parse(S.SettlementListQuery, q));
  }
  @Get('settlements/:id') @RequirePermission('fin.settlement.view') settlement(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.settlements.get(id);
  }
  @Post('settlements/import') @RequirePermission('fin.settlement.manage') importSettlement(
    @Body() b: unknown,
  ) {
    return this.settlements.import(parse(S.SettlementImportIn, b));
  }
  @Post('settlements/:id/match')
  @HttpCode(200)
  @RequirePermission('fin.settlement.manage')
  match(@Param('id', ParseUUIDPipe) id: string) {
    return this.settlements.match(id);
  }
  @Post('settlements/:id/post')
  @HttpCode(200)
  @RequirePermission('fin.settlement.manage')
  postSettlement(@Param('id', ParseUUIDPipe) id: string) {
    return this.settlements.post(id);
  }

  // ---------- accounting export (I11) ----------
  @Get('accounting-exports') @RequirePermission('fin.export.run') exportList(@Query() q: unknown) {
    return this.exports.list(parse(LeQuery, q).legalEntityId);
  }
  @Post('accounting-exports') @RequirePermission('fin.export.run') exportJournals(@Body() b: unknown) {
    return this.exports.export(parse(S.AccountingExportIn, b));
  }
}
