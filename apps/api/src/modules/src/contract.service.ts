import { Inject, Injectable } from '@nestjs/common';
import { StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import type * as S from './src.schemas.js';

export type ContractStatus = 'draft' | 'active' | 'expired' | 'terminated';
type ContractAction = 'activate' | 'expire' | 'terminate';

/** Supplier contract lifecycle (spec §5.7 `src.supplier_contract.status`). */
export const contractLifecycle = new StateMachine<ContractStatus, ContractAction>('supplier_contract', {
  activate: { from: ['draft'], to: 'active' },
  expire: { from: ['active'], to: 'expired' },
  terminate: { from: ['draft', 'active'], to: 'terminated' },
});

/** Days before the end date that the reminder goes out [OWN DQ 2.9]. */
export const CONTRACT_REMINDER_DAYS = 60;

export interface ContractRow {
  id: string;
  supplier_id: string;
  contract_no: string;
  start_date: string;
  end_date: string;
  owner_user_id: string;
  penalty_basis: string;
  penalty_rate_pct: string | null;
  penalty_cap_pct: string | null;
  grace_days: number;
  status: ContractStatus;
  reminder_sent_at: Date | null;
}

@Injectable()
export class ContractService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
  ) {}

  list(q: z.infer<typeof S.ContractListQuery>) {
    return this.db
      .query(
        `SELECT c.*, s.supplier_code, s.legal_name AS supplier_name, (c.end_date - current_date) AS days_to_end
         FROM src.supplier_contract c JOIN src.supplier s ON s.id = c.supplier_id
         WHERE ($1::uuid IS NULL OR c.supplier_id = $1) AND ($2::text IS NULL OR c.status = $2)
           AND ($3::int IS NULL OR (c.status = 'active' AND c.end_date <= current_date + $3::int))
         ORDER BY c.end_date LIMIT 1000`,
        [q.supplierId ?? null, q.status ?? null, q.expiringWithinDays ?? null],
      )
      .then(toApiAll);
  }

  async row(id: string) {
    return getRow<ContractRow>(this.db, 'src.supplier_contract', id, 'Contract');
  }

  async get(id: string) {
    const c = await this.row(id);
    return { ...toApi(c), allowedActions: contractLifecycle.allowedActions(c.status) };
  }

  private async assertOwner(userId: string) {
    if (!(await this.db.one(`SELECT 1 FROM iam."user" WHERE id = $1 AND status = 'active'`, [userId])))
      throw AppError.rule('SRC_CONTRACT_OWNER_INACTIVE', 'The contract owner must be an active user');
  }

  async create(v: z.infer<typeof S.ContractIn>) {
    await this.assertOwner(v.ownerUserId);
    return this.db.tx(async () => {
      await getRow(this.db, 'src.supplier', v.supplierId, 'Supplier');
      if (await this.db.one(`SELECT 1 FROM src.supplier_contract WHERE contract_no = $1`, [v.contractNo]))
        throw AppError.conflict('SRC_CONTRACT_NO_TAKEN', `Contract ${v.contractNo} exists`);
      const row = await insertRow<ContractRow>(this.db, 'src.supplier_contract', { ...v, status: 'draft' });
      await this.audit.record({
        action: 'create',
        subjectType: 'src.supplier_contract',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  async update(id: string, v: z.infer<typeof S.ContractPatch>, version?: number) {
    if (v.ownerUserId) await this.assertOwner(v.ownerUserId);
    return this.db.tx(async () => {
      const before = await lockRow<ContractRow>(this.db, 'src.supplier_contract', id, 'Contract');
      if (before.status === 'expired' || before.status === 'terminated')
        throw AppError.rule('SRC_CONTRACT_CLOSED', `Contract is ${before.status}`);
      const patch: Record<string, unknown> = { ...v };
      // A new end date gets its own reminder (AC-09 is "one reminder per end date").
      if (v.endDate && v.endDate !== before.end_date) {
        if (v.endDate < before.start_date)
          throw AppError.rule('SRC_CONTRACT_DATES', 'endDate must be on or after startDate');
        patch.reminderSentAt = null;
      }
      const row = await updateRow(this.db, 'src.supplier_contract', id, patch, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'src.supplier_contract',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  async transition(id: string, action: ContractAction) {
    return this.db.tx(async () => {
      const c = await lockRow<ContractRow>(this.db, 'src.supplier_contract', id, 'Contract');
      const r = contractLifecycle.transition(c.status, action);
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      const row = await updateRow(this.db, 'src.supplier_contract', id, { status: r.value });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'src.supplier_contract',
        subjectId: id,
        before: { status: c.status },
        after: { status: r.value },
      });
      return toApi(row);
    });
  }

  /** Penalty and grace terms for PRD (delay penalties, §6.3). */
  async terms(id: string) {
    const c = await this.row(id);
    return {
      contractId: c.id,
      penaltyBasis: c.penalty_basis,
      penaltyRatePct: c.penalty_rate_pct,
      penaltyCapPct: c.penalty_cap_pct,
      graceDays: c.grace_days,
      startDate: c.start_date,
      endDate: c.end_date,
    };
  }

  /**
   * Job (AC-09): active contracts ending within 60 days get exactly one reminder, to the owner and the Sourcing
   * Manager(s) [ASM OD-49]. `reminder_sent_at` is claimed with SKIP LOCKED in the same transaction as the messages,
   * so overlapping runs and re-runs never send twice. Contracts past their end date become `expired`.
   */
  async sendExpiryReminders(): Promise<{ reminded: number; expired: number }> {
    const due = await this.db.query<ContractRow & { supplier_name: string; days: number }>(
      `SELECT c.*, s.legal_name AS supplier_name, (c.end_date - current_date) AS days
       FROM src.supplier_contract c JOIN src.supplier s ON s.id = c.supplier_id
       WHERE c.status = 'active' AND c.reminder_sent_at IS NULL AND c.end_date >= current_date
         AND c.end_date <= current_date + $1::int
       ORDER BY c.end_date LIMIT 500`,
      [CONTRACT_REMINDER_DAYS],
    );
    let reminded = 0;
    for (const c of due) {
      const sent = await this.db.tx(async () => {
        const claimed = await this.db.one<{ id: string }>(
          `UPDATE src.supplier_contract SET reminder_sent_at = now()
           WHERE id = (SELECT id FROM src.supplier_contract WHERE id = $1 AND reminder_sent_at IS NULL FOR UPDATE SKIP LOCKED)
           RETURNING id`,
          [c.id],
        );
        if (!claimed) return false;
        const endDate = String(c.end_date).slice(0, 10);
        const recipients = await this.reminderRecipients(c.owner_user_id, c.supplier_id);
        for (const u of recipients)
          await this.messaging.send({
            templateCode: 'SRC_CONTRACT_EXPIRING',
            channel: 'email',
            recipient: u.email,
            userId: u.id,
            variables: { contractNo: c.contract_no, supplier: c.supplier_name, endDate, days: c.days },
            relatedType: 'src.supplier_contract',
            relatedId: c.id,
          });
        await this.outbox.publish('src.contract.expiring', 'src.supplier_contract', c.id, {
          contractId: c.id,
          contractNo: c.contract_no,
          supplierId: c.supplier_id,
          endDate,
          ownerUserId: c.owner_user_id,
        });
        return true;
      });
      if (sent) reminded++;
    }
    const expired = await this.db.query<{ id: string }>(
      `SELECT id FROM src.supplier_contract WHERE status = 'active' AND end_date < current_date LIMIT 500`,
    );
    for (const e of expired) await this.transition(e.id, 'expire');
    return { reminded, expired: expired.length };
  }

  private async reminderRecipients(ownerId: string, _supplierId: string) {
    return this.db.query<{ id: string; email: string }>(
      `SELECT u.id, u.email FROM iam."user" u WHERE u.id = $1 AND u.status = 'active'
       UNION
       SELECT u.id, u.email FROM iam.role_assignment ra JOIN iam.role r ON r.id = ra.role_id AND r.code = 'SOURCING_MANAGER'
       JOIN iam."user" u ON u.id = ra.user_id AND u.status = 'active'
       WHERE (ra.valid_to IS NULL OR ra.valid_to >= current_date)`,
      [ownerId],
    );
  }
}
