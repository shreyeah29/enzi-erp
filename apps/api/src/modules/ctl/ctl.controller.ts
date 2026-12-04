import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import * as S from './ctl.schemas.js';
import { ExceptionService } from './exception.service.js';

@Controller('admin/ctl')
export class CtlController {
  constructor(@Inject(ExceptionService) private readonly ex: ExceptionService) {}

  @Get('exceptions') @RequirePermission('ctl.exception.view') list(@Query() q: unknown) {
    return this.ex.list(parse(S.ListQuery, q));
  }
  @Post('exceptions') @RequirePermission('ctl.exception.reassign') raise(@Body() b: unknown) {
    return this.ex.raise(parse(S.RaiseIn, b));
  }
  @Get('exceptions/:id') @RequirePermission('ctl.exception.view') get(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ex.get(id);
  }
  @Post('exceptions/:id/acknowledge')
  @HttpCode(200)
  @RequirePermission('ctl.exception.view')
  ack(@Param('id', ParseUUIDPipe) id: string) {
    return this.ex.acknowledge(id);
  }
  @Post('exceptions/:id/reassign')
  @HttpCode(200)
  @RequirePermission('ctl.exception.reassign')
  reassign(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.ex.reassign(id, parse(S.ReassignIn, b));
  }
  @Post('exceptions/:id/comments')
  @HttpCode(200)
  @RequirePermission('ctl.exception.view')
  comment(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.ex.comment(id, parse(S.CommentIn, b).note);
  }
  @Post('exceptions/:id/resolve')
  @HttpCode(200)
  @RequirePermission('ctl.exception.view')
  resolve(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.ex.resolve(id, parse(S.ResolveIn, b));
  }
  @Post('exceptions/:id/close')
  @HttpCode(200)
  @RequirePermission('ctl.exception.close')
  close(@Param('id', ParseUUIDPipe) id: string) {
    return this.ex.close(id);
  }
  @Post('exceptions/:id/reopen')
  @HttpCode(200)
  @RequirePermission('ctl.exception.close')
  reopen(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.ex.reopen(id, parse(S.CommentIn, b).note);
  }
  @Get('exception-rules') @RequirePermission('ctl.exception.view_all', 'ctl.rule.manage') rules() {
    return this.ex.rules();
  }
  @Patch('exception-rules/:type')
  @RequirePermission('ctl.rule.manage')
  updateRule(@Param('type') type: string, @Body() b: unknown) {
    return this.ex.updateRule(type, parse(S.RulePatch, b));
  }
}
