import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import type * as S from './ctl.schemas.js';

interface ExceptionRow {
  id: string;
  exception_no: string;
  exception_type: string;
  title: string;
  status: string;
  owner_user_id: string;
  deadline_at: Date;
  legal_entity_id: string | null;
  location_id: string | null;
  row_version: number;
}
interface RuleRow {
  exception_type: string;
  default_owner_role_id: string;
  escalation_role_id: string | null;
  deadline_hours: number;
  escalate_after_hours: number | null;
  default_severity: string;
  active: boolean;
}

const AUTO_CLOSE_DAYS = 7;

/** Returns the user id of a user's line manager, or null. Registered by HR (reporting lines live there). */
export type ManagerResolver = (userId: string) => Promise<string | null>;
const ACTIVE = ['open', 'acknowledged'];

/**
 * Exception register (spec §4.18, §6.15). Every operational problem becomes one owned record with a deadline.
 * `raise` is idempotent per open source: a second raise for the same type and source returns the open record.
 */
@Injectable()
export class ExceptionService {
  private managerResolver: ManagerResolver | null = null;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(OrgService) private readonly org: OrgService,
  ) {}

  /**
   * Optional hook (additive): once HR registers a resolver, escalation also notifies the owner's line manager, in
   * addition to the rule's escalation role. CTL does not import HR; HR calls this from its onModuleInit.
   */
  registerManagerResolver(fn: ManagerResolver) {
    this.managerResolver = fn;
  }

  /** Find the most specific active holder of a role for a target: location, then legal entity, then global. */
  async userWithRole(roleId: string, t: { legalEntityId?: string | null; locationId?: string | null }) {
    const r = await this.db.one<{ user_id: string }>(
      `SELECT ra.user_id FROM iam.role_assignment ra JOIN iam."user" u ON u.id = ra.user_id AND u.status = 'active'
       WHERE ra.role_id = $1 AND (ra.valid_from IS NULL OR ra.valid_from <= current_date) AND (ra.valid_to IS NULL OR ra.valid_to >= current_date)
         AND (ra.scope_type = 'global'
              OR (ra.scope_type = 'legal_entity' AND ra.scope_id = $2)
              OR (ra.scope_type = 'location' AND ra.scope_id = $3))
       ORDER BY CASE ra.scope_type WHEN 'location' THEN 0 WHEN 'legal_entity' THEN 1 ELSE 2 END, ra.created_at
       LIMIT 1`,
      [roleId, t.legalEntityId ?? null, t.locationId ?? null],
    );
    return r?.user_id ?? null;
  }

  private async rule(type: string): Promise<RuleRow> {
    const r = await this.db.one<RuleRow>(`SELECT * FROM ctl.exception_rule WHERE exception_type = $1`, [
      type,
    ]);
    if (!r) throw AppError.notFound('Exception rule', type);
    return r;
  }

  private async event(exceptionId: string, event: string, data: Record<string, unknown> = {}) {
    await insertRow(
      this.db,
      'ctl.exception_event',
      { exceptionId, event, byUserId: RequestContext.userId(), data },
      { standard: false },
    );
  }

  private async notifyUser(
    userId: string,
    templateCode: string,
    vars: Record<string, string>,
    relatedId: string,
  ) {
    const u = await this.db.one<{ email: string }>(`SELECT email FROM iam."user" WHERE id = $1`, [userId]);
    if (!u) return;
    await this.messaging.send({
      templateCode,
      channel: 'email',
      recipient: u.email,
      userId,
      variables: vars,
      relatedType: 'ctl.exception',
      relatedId,
    });
  }

  async raise(v: S.RaiseIn): Promise<Record<string, unknown> & { id: string; duplicate: boolean }> {
    return this.db.tx(async () => {
      const existing = await this.db.one<ExceptionRow>(
        `SELECT * FROM ctl.exception WHERE exception_type = $1 AND source_type = $2 AND source_id = $3 AND status = ANY($4)`,
        [v.exceptionType, v.sourceType, v.sourceId, ACTIVE],
      );
      if (existing) return { ...toApi(existing), duplicate: true };
      const rule = await this.rule(v.exceptionType);
      if (!rule.active)
        throw AppError.rule('CTL_RULE_INACTIVE', `Exception type ${v.exceptionType} is inactive`);
      let legalEntityId = v.legalEntityId ?? null;
      if (v.locationId && !legalEntityId)
        legalEntityId = (await this.org.location(v.locationId)).legalEntityId;
      const owner =
        v.ownerUserId ??
        (await this.userWithRole(rule.default_owner_role_id, { legalEntityId, locationId: v.locationId })) ??
        (rule.escalation_role_id
          ? await this.userWithRole(rule.escalation_role_id, { legalEntityId, locationId: v.locationId })
          : null);
      if (!owner)
        throw AppError.rule('CTL_NO_OWNER', `No active user holds the owner role for ${v.exceptionType}`);
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('ctl.exception_seq')::text AS n`);
      const row = await insertRow<ExceptionRow>(this.db, 'ctl.exception', {
        exceptionNo: `EXC-${seq!.n.padStart(6, '0')}`,
        exceptionType: v.exceptionType,
        sourceType: v.sourceType,
        sourceId: v.sourceId,
        title: v.title,
        severity: v.severity ?? rule.default_severity,
        legalEntityId,
        locationId: v.locationId ?? null,
        ownerUserId: owner,
        deadlineAt: new Date(Date.now() + rule.deadline_hours * 3_600_000),
        data: v.data ?? {},
      });
      await this.event(row.id, 'created', { ownerUserId: owner });
      await this.audit.record({
        action: 'create',
        subjectType: 'ctl.exception',
        subjectId: row.id,
        after: row,
      });
      await this.outbox.publish('ctl.exception.raised', 'ctl.exception', row.id, {
        exceptionNo: row.exception_no,
        exceptionType: row.exception_type,
        ownerUserId: owner,
      });
      await this.notifyUser(
        owner,
        'CTL_EXCEPTION_ASSIGNED',
        {
          no: row.exception_no,
          type: row.exception_type,
          title: row.title,
          deadline: row.deadline_at.toISOString(),
        },
        row.id,
      );
      return { ...toApi(row), duplicate: false };
    });
  }

  /** Close the open exception for a source when the source fixed itself (for example a late PO that shipped). */
  async resolveForSource(
    type: string,
    sourceType: string,
    sourceId: string,
    reasonCode: string,
    note: string,
  ): Promise<boolean> {
    const r = await this.db.one<{ id: string }>(
      `SELECT id FROM ctl.exception WHERE exception_type = $1 AND source_type = $2 AND source_id = $3 AND status = ANY($4)`,
      [type, sourceType, sourceId, ACTIVE],
    );
    if (!r) return false;
    await this.resolveInternal(r.id, reasonCode, note);
    return true;
  }

  private async visibility(params: unknown[]): Promise<string> {
    const f = await this.access.scopeFilter('ctl.exception.view_all');
    const me = RequestContext.userId();
    params.push(me);
    const own = `e.owner_user_id = $${params.length}`;
    const scoped = scopeSql(f, 'e.legal_entity_id', 'e.location_id', params);
    return `(${own} OR ${scoped})`;
  }

  async list(q: z.infer<typeof S.ListQuery>) {
    const p: unknown[] = [];
    const where = [await this.visibility(p)];
    if (q.status === 'active') where.push(`e.status IN ('open','acknowledged')`);
    else if (q.status) where.push(`e.status = $${p.push(q.status)}`);
    if (q.type) where.push(`e.exception_type = $${p.push(q.type)}`);
    if (q.mine) where.push(`e.owner_user_id = $${p.push(RequestContext.userId())}`);
    if (q.overdue) where.push(`e.status IN ('open','acknowledged') AND e.deadline_at < now()`);
    if (q.locationId) where.push(`e.location_id = $${p.push(q.locationId)}`);
    p.push(q.limit);
    const rows = await this.db.query(
      `SELECT e.*, u.display_name AS owner_name, (e.status IN ('open','acknowledged') AND e.deadline_at < now()) AS overdue
       FROM ctl.exception e JOIN iam."user" u ON u.id = e.owner_user_id
       WHERE ${where.join(' AND ')} ORDER BY e.deadline_at LIMIT $${p.length}`,
      p,
    );
    return toApiAll(rows);
  }

  private async load(id: string, lock = false): Promise<ExceptionRow> {
    const p: unknown[] = [id];
    const vis = await this.visibility(p);
    const row = await this.db.one<ExceptionRow>(
      `SELECT e.* FROM ctl.exception e WHERE e.id = $1 AND ${vis}${lock ? ' FOR UPDATE' : ''}`,
      p,
    );
    if (!row) throw AppError.notFound('Exception', id);
    return row;
  }

  async get(id: string) {
    const row = await this.load(id);
    const events = await this.db.query(
      `SELECT ev.*, u.display_name AS by_name FROM ctl.exception_event ev LEFT JOIN iam."user" u ON u.id = ev.by_user_id
       WHERE ev.exception_id = $1 ORDER BY ev.at, ev.id`,
      [id],
    );
    return { ...toApi(row), events: toApiAll(events) };
  }

  private async assertOwnerOrManager(row: ExceptionRow) {
    if (RequestContext.userId() === row.owner_user_id) return;
    await this.access.assert('ctl.exception.reassign', {
      legalEntityId: row.legal_entity_id,
      locationId: row.location_id,
    });
  }

  async acknowledge(id: string) {
    return this.db.tx(async () => {
      const row = await this.load(id, true);
      await this.assertOwnerOrManager(row);
      if (row.status !== 'open') throw AppError.rule('CTL_BAD_STATE', `Exception is ${row.status}`);
      const out = await updateRow(this.db, 'ctl.exception', id, { status: 'acknowledged' });
      await this.event(id, 'acknowledged');
      await this.audit.record({
        action: 'state_change',
        subjectType: 'ctl.exception',
        subjectId: id,
        after: { status: 'acknowledged' },
      });
      return toApi(out);
    });
  }

  async reassign(id: string, v: z.infer<typeof S.ReassignIn>) {
    return this.db.tx(async () => {
      const row = await this.load(id, true);
      await this.access.assert('ctl.exception.reassign', {
        legalEntityId: row.legal_entity_id,
        locationId: row.location_id,
      });
      if (!ACTIVE.includes(row.status)) throw AppError.rule('CTL_BAD_STATE', `Exception is ${row.status}`);
      const patch: Record<string, unknown> = {};
      if (v.ownerUserId && v.ownerUserId !== row.owner_user_id) {
        const u = await this.db.one(`SELECT 1 FROM iam."user" WHERE id = $1 AND status = 'active'`, [
          v.ownerUserId,
        ]);
        if (!u) throw AppError.rule('CTL_OWNER_INACTIVE', 'New owner must be an active user');
        patch.ownerUserId = v.ownerUserId;
        patch.status = 'open';
        await this.event(id, 'reassigned', { from: row.owner_user_id, to: v.ownerUserId, note: v.note });
      }
      if (v.deadlineAt) {
        patch.deadlineAt = new Date(v.deadlineAt);
        patch.escalatedAt = null;
        await this.event(id, 'deadline_changed', { from: row.deadline_at, to: v.deadlineAt, note: v.note });
      }
      const out = await updateRow<ExceptionRow>(this.db, 'ctl.exception', id, patch);
      await this.audit.record({
        action: 'update',
        subjectType: 'ctl.exception',
        subjectId: id,
        before: { ownerUserId: row.owner_user_id, deadlineAt: row.deadline_at },
        after: { ...patch, note: v.note },
      });
      if (patch.ownerUserId)
        await this.notifyUser(
          v.ownerUserId!,
          'CTL_EXCEPTION_ASSIGNED',
          {
            no: out.exception_no,
            type: out.exception_type,
            title: out.title,
            deadline: out.deadline_at.toISOString(),
          },
          id,
        );
      return toApi(out);
    });
  }

  async comment(id: string, note: string) {
    return this.db.tx(async () => {
      await this.load(id);
      await this.event(id, 'commented', { note });
      return this.get(id);
    });
  }

  async resolve(id: string, v: z.infer<typeof S.ResolveIn>) {
    return this.db.tx(async () => {
      const row = await this.load(id, true);
      await this.assertOwnerOrManager(row);
      return this.resolveInternal(id, v.reasonCode, v.note);
    });
  }

  private async resolveInternal(id: string, reasonCode: string, note: string) {
    return this.db.tx(async () => {
      const row = await this.db.one<ExceptionRow>(`SELECT * FROM ctl.exception WHERE id = $1 FOR UPDATE`, [
        id,
      ]);
      if (!row || !ACTIVE.includes(row.status))
        throw AppError.rule('CTL_BAD_STATE', `Exception is ${row?.status ?? 'missing'}`);
      if (!note.trim()) throw AppError.rule('REASON_NOTE_REQUIRED', 'A resolution note is required');
      const reasonId = await this.org.assertReason('exception_resolution', reasonCode, note);
      const out = await updateRow(this.db, 'ctl.exception', id, {
        status: 'resolved',
        resolutionReasonCodeId: reasonId,
        resolutionNote: note,
        resolvedAt: new Date(),
        resolvedBy: RequestContext.userId(),
      });
      await this.event(id, 'resolved', { reasonCode, note });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'ctl.exception',
        subjectId: id,
        after: { status: 'resolved', reasonCode, note },
      });
      await this.outbox.publish('ctl.exception.resolved', 'ctl.exception', id, { reasonCode });
      return toApi(out);
    });
  }

  async close(id: string) {
    return this.db.tx(async () => {
      const row = await this.load(id, true);
      await this.access.assert('ctl.exception.close', {
        legalEntityId: row.legal_entity_id,
        locationId: row.location_id,
      });
      if (row.status !== 'resolved')
        throw AppError.rule('CTL_BAD_STATE', 'Only resolved exceptions can be closed');
      const out = await updateRow(this.db, 'ctl.exception', id, { status: 'closed', closedAt: new Date() });
      await this.event(id, 'closed');
      await this.audit.record({
        action: 'state_change',
        subjectType: 'ctl.exception',
        subjectId: id,
        after: { status: 'closed' },
      });
      return toApi(out);
    });
  }

  async reopen(id: string, note: string) {
    return this.db.tx(async () => {
      const row = await this.load(id, true);
      await this.access.assert('ctl.exception.close', {
        legalEntityId: row.legal_entity_id,
        locationId: row.location_id,
      });
      if (row.status !== 'resolved')
        throw AppError.rule('CTL_BAD_STATE', 'Only resolved exceptions can be reopened');
      const out = await updateRow(this.db, 'ctl.exception', id, {
        status: 'open',
        resolutionReasonCodeId: null,
        resolutionNote: null,
        resolvedAt: null,
        resolvedBy: null,
      });
      await this.event(id, 'reopened', { note });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'ctl.exception',
        subjectId: id,
        after: { status: 'open', note },
      });
      return toApi(out);
    });
  }

  /**
   * Job: past-deadline exceptions notify the rule's escalation role and, when HR has registered a manager resolver, the
   * owner's line manager too. They stay open.
   */
  async escalateOverdue(): Promise<number> {
    const rows = await this.db.query<
      ExceptionRow & {
        escalation_role_id: string | null;
        escalate_after_hours: number | null;
        owner_name: string;
      }
    >(
      `SELECT e.*, r.escalation_role_id, r.escalate_after_hours, u.display_name AS owner_name
       FROM ctl.exception e JOIN ctl.exception_rule r ON r.exception_type = e.exception_type
       JOIN iam."user" u ON u.id = e.owner_user_id
       WHERE e.status IN ('open','acknowledged') AND e.escalated_at IS NULL
         AND e.deadline_at + make_interval(hours => coalesce(r.escalate_after_hours, 0)) < now()
       ORDER BY e.deadline_at LIMIT 500`,
    );
    for (const r of rows) {
      await this.db.tx(async () => {
        await this.db.query(`UPDATE ctl.exception SET escalated_at = now() WHERE id = $1`, [r.id]);
        const to = r.escalation_role_id
          ? await this.userWithRole(r.escalation_role_id, {
              legalEntityId: r.legal_entity_id,
              locationId: r.location_id,
            })
          : null;
        const manager = this.managerResolver ? await this.managerResolver(r.owner_user_id) : null;
        const managerUserId = manager && manager !== to && manager !== r.owner_user_id ? manager : null;
        await this.event(r.id, 'escalated', { notifiedUserId: to, managerUserId });
        await this.outbox.publish('ctl.exception.overdue', 'ctl.exception', r.id, {
          exceptionNo: r.exception_no,
          ownerUserId: r.owner_user_id,
          notifiedUserId: to,
          managerUserId,
        });
        const vars = {
          no: r.exception_no,
          type: r.exception_type,
          owner: r.owner_name,
          deadline: r.deadline_at.toISOString(),
          title: r.title,
        };
        if (to) await this.notifyUser(to, 'CTL_EXCEPTION_OVERDUE', vars, r.id);
        if (managerUserId) await this.notifyUser(managerUserId, 'CTL_EXCEPTION_OVERDUE', vars, r.id);
      });
    }
    return rows.length;
  }

  /** Job: resolved exceptions close automatically after seven days. */
  async autoClose(): Promise<number> {
    const rows = await this.db.query<{ id: string }>(
      `UPDATE ctl.exception SET status = 'closed', closed_at = now(), updated_at = now(), row_version = row_version + 1
       WHERE status = 'resolved' AND resolved_at < now() - make_interval(days => $1) RETURNING id`,
      [AUTO_CLOSE_DAYS],
    );
    for (const r of rows) await this.event(r.id, 'closed', { auto: true });
    return rows.length;
  }

  rules() {
    return this.db
      .query(
        `SELECT r.*, o.code AS default_owner_role_code, e.code AS escalation_role_code FROM ctl.exception_rule r
         JOIN iam.role o ON o.id = r.default_owner_role_id LEFT JOIN iam.role e ON e.id = r.escalation_role_id
         ORDER BY r.exception_type`,
      )
      .then(toApiAll);
  }

  async updateRule(type: string, v: z.infer<typeof S.RulePatch>) {
    return this.db.tx(async () => {
      const before = await this.db.one<{ id: string }>(
        `SELECT * FROM ctl.exception_rule WHERE exception_type = $1`,
        [type],
      );
      if (!before) throw AppError.notFound('Exception rule', type);
      const roleId = async (code: string) => {
        const r = await this.db.one<{ id: string }>(`SELECT id FROM iam.role WHERE code = $1`, [code]);
        if (!r) throw AppError.notFound('Role', code);
        return r.id;
      };
      const { defaultOwnerRoleCode, escalationRoleCode, ...rest } = v;
      const patch: Record<string, unknown> = { ...rest };
      if (defaultOwnerRoleCode) patch.defaultOwnerRoleId = await roleId(defaultOwnerRoleCode);
      if (escalationRoleCode !== undefined)
        patch.escalationRoleId = escalationRoleCode ? await roleId(escalationRoleCode) : null;
      const out = await updateRow(this.db, 'ctl.exception_rule', before.id, patch);
      await this.audit.record({
        action: 'update',
        subjectType: 'ctl.exception_rule',
        subjectId: before.id,
        before,
        after: out,
      });
      return toApi(out);
    });
  }
}
