import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ifMatch } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { CaseService } from './case.service.js';
import * as S from './cs.schemas.js';

/** Back Office case workspace (spec §8.2 CS row, UI-21). */
@Controller('admin/cs')
export class CsController {
  constructor(@Inject(CaseService) private readonly cases: CaseService) {}

  // ---------- cases ----------
  @Get('cases') @RequirePermission('cs.case.view') list(@Query() q: unknown) {
    return this.cases.list(parse(S.ListQuery, q));
  }
  @Post('cases') @RequirePermission('cs.case.create') create(@Body() b: unknown) {
    return this.cases.create(parse(S.CaseIn, b));
  }
  /** Negative review entry (OD-48: manual, with source and rating). */
  @Post('cases/reviews') @RequirePermission('cs.case.create') review(@Body() b: unknown) {
    return this.cases.enterReview(parse(S.ReviewIn, b));
  }
  @Get('cases/:id') @RequirePermission('cs.case.view') get(@Param('id', ParseUUIDPipe) id: string) {
    return this.cases.get(id);
  }
  @Patch('cases/:id')
  @RequirePermission('cs.case.work')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') v?: string) {
    return this.cases.update(id, parse(S.CasePatch, b), ifMatch(v));
  }
  @Post('cases/:id/assign')
  @HttpCode(200)
  @RequirePermission('cs.case.work', 'cs.case.assign')
  assign(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.cases.assign(id, parse(S.AssignIn, b));
  }
  @Post('cases/:id/notes')
  @HttpCode(200)
  @RequirePermission('cs.case.work')
  note(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.cases.addNote(id, parse(S.NoteIn, b));
  }
  @Post('cases/:id/replies')
  @HttpCode(200)
  @RequirePermission('cs.case.work')
  reply(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.cases.reply(id, parse(S.ReplyIn, b));
  }
  @Post('cases/:id/attachments')
  @HttpCode(200)
  @RequirePermission('cs.case.work')
  attach(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.cases.attach(id, parse(S.AttachmentIn, b));
  }
  @Post('cases/:id/resolve')
  @HttpCode(200)
  @RequirePermission('cs.case.work')
  resolve(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.cases.resolve(id, parse(S.ResolveIn, b));
  }
  @Post('cases/:id/close')
  @HttpCode(200)
  @RequirePermission('cs.case.close')
  close(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.cases.close(id, parse(S.CloseIn, b ?? {}));
  }
  @Post('cases/:id/reopen')
  @HttpCode(200)
  @RequirePermission('cs.case.close')
  reopen(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.cases.reopen(id, parse(S.ReopenIn, b));
  }

  // ---------- configuration ----------
  @Get('categories') @RequirePermission('cs.case.view') categories() {
    return this.cases.categories();
  }
  @Post('categories') @RequirePermission('cs.config.manage') createCategory(@Body() b: unknown) {
    return this.cases.createCategory(parse(S.CategoryIn, b));
  }
  @Patch('categories/:code')
  @RequirePermission('cs.config.manage')
  updateCategory(@Param('code') code: string, @Body() b: unknown) {
    return this.cases.updateCategory(code, parse(S.CategoryPatch, b));
  }
  @Get('sla-policies') @RequirePermission('cs.case.view') sla() {
    return this.cases.slaPolicies();
  }
  @Patch('sla-policies/:priority')
  @RequirePermission('cs.config.manage')
  updateSla(@Param('priority') priority: string, @Body() b: unknown) {
    return this.cases.updateSla(parse(S.Priority, priority), parse(S.SlaPatch, b));
  }

  // ---------- reports (§4.15 e) ----------
  @Get('reports/open-by-age') @RequirePermission('cs.report.view') openByAge() {
    return this.cases.openByAge();
  }
  @Get('reports/resolution-time') @RequirePermission('cs.report.view') resolutionTime(@Query() q: unknown) {
    return this.cases.resolutionTime(parse(S.ReportQuery, q));
  }
  @Get('reports/complaint-reasons') @RequirePermission('cs.report.view') reasons(@Query() q: unknown) {
    return this.cases.reasons(parse(S.ReportQuery, q));
  }
}
