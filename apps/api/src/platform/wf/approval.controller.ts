import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { parse } from '../http/validation.js';
import { RequirePermission } from '../iam/permissions.decorator.js';
import { ApprovalService } from './approval.service.js';

const Decide = z.object({
  decision: z.enum(['approve', 'reject']),
  comment: z.string().max(2000).optional(),
  channel: z.enum(['web', 'email_link', 'whatsapp_link', 'mobile']).default('web'),
});

@Controller('admin/approvals')
export class ApprovalController {
  constructor(@Inject(ApprovalService) private readonly approvals: ApprovalService) {}

  @Get('inbox')
  @RequirePermission('wf.approval.view')
  inbox() {
    return this.approvals.inbox();
  }

  @Get('mine')
  @RequirePermission('wf.approval.view')
  mine() {
    return this.approvals.mine();
  }

  @Get(':id')
  @RequirePermission('wf.approval.view')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.approvals.get(id);
  }

  @Post(':id/decision')
  @HttpCode(200)
  @RequirePermission('wf.approval.decide')
  decide(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    const d = parse(Decide, b);
    return this.approvals.decide(id, d.decision, d.comment, d.channel);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('wf.approval.view')
  cancel(@Param('id', ParseUUIDPipe) id: string) {
    return this.approvals.cancel(id);
  }
}
