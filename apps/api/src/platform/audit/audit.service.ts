import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';

export type AuditAction =
  | 'create'
  | 'update'
  | 'state_change'
  | 'approve'
  | 'reject'
  | 'export'
  | 'login'
  | 'login_failed'
  | 'view_sensitive'
  | 'denied'
  | 'delete';

export interface AuditEntry {
  action: AuditAction;
  subjectType: string;
  subjectId?: string | null;
  before?: unknown;
  after?: unknown;
}

/** Append-only audit trail (spec §5.4.5, AC-06). Joins the caller's transaction when there is one. */
@Injectable()
export class AuditService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async record(e: AuditEntry): Promise<void> {
    const ctx = RequestContext.current();
    const a = ctx.actor;
    await this.db.query(
      `INSERT INTO audit.audit_log (id, actor_type, actor_id, action, subject_type, subject_id, before, after, ip, device_id, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        uuidv7(),
        a.type,
        a.id ?? null,
        e.action,
        e.subjectType,
        e.subjectId ?? null,
        e.before === undefined ? null : JSON.stringify(e.before),
        e.after === undefined ? null : JSON.stringify(e.after),
        ctx.ip ?? null,
        ctx.deviceId ?? null,
        ctx.requestId,
      ],
    );
  }

  /** Audit something that must survive even if the surrounding transaction rolls back (denials, failed logins). */
  async recordDetached(e: AuditEntry): Promise<void> {
    await this.db.detached(() => this.record(e));
  }
}
