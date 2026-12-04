import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { parse } from '../http/validation.js';
import { RequirePermission } from '../iam/permissions.decorator.js';
import { MessagingService, TemplateIn } from './messaging.service.js';

@Controller('admin')
export class MessagingController {
  constructor(@Inject(MessagingService) private readonly msg: MessagingService) {}

  @Get('message-templates')
  @RequirePermission('msg.template.manage')
  templates() {
    return this.msg.listTemplates();
  }

  @Post('message-templates')
  @RequirePermission('msg.template.manage')
  create(@Body() b: unknown) {
    return this.msg.createTemplate(parse(TemplateIn, b));
  }

  @Post('message-templates/:id/approve')
  @HttpCode(200)
  @RequirePermission('msg.template.manage')
  approve(@Param('id', ParseUUIDPipe) id: string) {
    return this.msg.approveTemplate(id);
  }

  @Get('messages')
  @RequirePermission('msg.message.view')
  messages(@Query() q: unknown) {
    return this.msg.list(
      parse(
        z.object({
          relatedType: z.string().optional(),
          relatedId: z.uuid().optional(),
          status: z.string().optional(),
        }),
        q,
      ),
    );
  }
}
