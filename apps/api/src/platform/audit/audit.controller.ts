import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { toApiAll } from '../db/sql.js';
import { parse } from '../http/validation.js';
import { AccessService } from '../iam/access.service.js';
import { RequirePermission } from '../iam/permissions.decorator.js';
import { AuditService } from './audit.service.js';

const Q = z.object({
  subjectType: z.string().optional(),
  subjectId: z.uuid().optional(),
  actorId: z.uuid().optional(),
  action: z.string().optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

/** Restricted subjects (salary etc.) are visible only to holders of the matching restricted permission (AC-45). */
const RESTRICTED_PREFIXES: [string, string][] = [
  ['hr.compensation', 'hr.compensation.view'],
  ['hr.payroll', 'hr.compensation.view'],
];

@Controller('admin/audit-log')
export class AuditController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Get()
  @RequirePermission('audit.log.view')
  async search(@Query() q: unknown) {
    const f = parse(Q, q);
    const hidden: string[] = [];
    for (const [prefix, perm] of RESTRICTED_PREFIXES)
      if (!(await this.access.canAnywhere(perm))) hidden.push(`${prefix}%`);
    const rows = await this.db.query(
      `SELECT * FROM audit.audit_log
       WHERE ($1::text IS NULL OR subject_type = $1) AND ($2::uuid IS NULL OR subject_id = $2) AND ($3::uuid IS NULL OR actor_id = $3)
         AND ($4::text IS NULL OR action = $4) AND ($5::timestamptz IS NULL OR occurred_at >= $5) AND ($6::timestamptz IS NULL OR occurred_at < $6)
         AND NOT (subject_type LIKE ANY ($7::text[]))
       ORDER BY occurred_at DESC, id DESC LIMIT $8`,
      [
        f.subjectType ?? null,
        f.subjectId ?? null,
        f.actorId ?? null,
        f.action ?? null,
        f.from ?? null,
        f.to ?? null,
        hidden,
        f.limit,
      ],
    );
    if (RequestContext.actor().type === 'user' && rows.length) {
      await this.audit.record({
        action: 'view_sensitive',
        subjectType: 'audit.audit_log',
        after: { filter: f, rows: rows.length },
      });
    }
    return toApiAll(rows);
  }
}
