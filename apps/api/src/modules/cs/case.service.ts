import { Inject, Injectable } from '@nestjs/common';
import { StateMachine } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { CustomerService } from '../crm/index.js';
import { ExceptionService } from '../ctl/index.js';
import type * as S from './cs.schemas.js';

export const CASE_SUBJECT = 'cs.case';

type Status = 'open' | 'in_progress' | 'resolved' | 'closed';
type Action = 'start' | 'resolve' | 'close' | 'reopen';

/**
 * Case lifecycle (§5.18 statuses). Work on an open case moves it to in_progress. A case is resolved and closed only
 * with a resolution note (§4.15 c); closing an unresolved case resolves it first. Closed is final [ASM].
 */
export const CaseMachine = new StateMachine<Status, Action>('Case', {
  start: { from: ['open'], to: 'in_progress' },
  resolve: { from: ['open', 'in_progress'], to: 'resolved' },
  close: { from: ['open', 'in_progress', 'resolved'], to: 'closed' },
  reopen: { from: ['resolved'], to: 'in_progress' },
});

export interface CaseRow {
  id: string;
  case_no: string;
  customer_id: string | null;
  case_type: S.CaseType;
  category_id: string | null;
  source: string;
  subject: string;
  description: string | null;
  related_type: string | null;
  related_id: string | null;
  legal_entity_id: string | null;
  location_id: string | null;
  rating: number | null;
  review_source: string | null;
  priority: S.Priority;
  assigned_to: string | null;
  first_response_due_at: Date | null;
  first_response_at: Date | null;
  sla_due_at: Date;
  sla_breached_at: Date | null;
  exception_id: string | null;
  status: Status;
  resolution_note: string | null;
  resolved_at: Date | null;
  created_at: Date;
  row_version: number;
}

interface CategoryRow {
  id: string;
  code: string;
  case_type: string;
  default_priority: S.Priority;
  active: boolean;
}

/** Input for cases opened by other modules or event handlers (source `system`). */
export interface SystemCaseIn {
  caseType: S.CaseType;
  categoryCode?: string;
  customerId?: string | null;
  relatedType: S.RelatedType;
  relatedId: string;
  subject: string;
  description?: string;
  priority?: S.Priority;
  locationId?: string | null;
}

interface OpenIn {
  customerId: string | null;
  caseType: S.CaseType;
  source: 'phone' | 'email' | 'whatsapp' | 'review_site' | 'system';
  categoryCode?: string | undefined;
  subject: string;
  description?: string | undefined;
  priority?: S.Priority | undefined;
  locationId?: string | null | undefined;
  assignedTo?: string | undefined;
  relatedType?: string | undefined;
  relatedId?: string | undefined;
  rating?: number | undefined;
  reviewSource?: string | undefined;
  reviewRef?: string | undefined;
  reviewedAt?: string | undefined;
  strictCustomer: boolean;
}

const ACTIVE: Status[] = ['open', 'in_progress'];
const HOUR = 3_600_000;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/**
 * Customer service cases (spec §4.15, §5.18). Cases are linked to a CRM customer (through `CustomerService`) and
 * optionally to an order, fulfilment, sale or return by id. Every case has a category, a priority, an SLA, an assignee,
 * notes (internal, inbound copied in, outbound replies sent through PLT msg) and attachments (PLT doc).
 * Negative reviews raise a `negative_review` CTL exception (§6.15) from the `cs.case.opened` event.
 */
@Injectable()
export class CaseService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(ExceptionService) private readonly exceptions: ExceptionService,
  ) {}

  // ---------- helpers ----------

  private async category(code: string, caseType: string): Promise<CategoryRow> {
    const c = await this.db.one<CategoryRow>(`SELECT * FROM cs.case_category WHERE code = $1`, [code]);
    if (!c || !c.active) throw AppError.rule('CS_CATEGORY_UNKNOWN', `Unknown or inactive category ${code}`);
    if (c.case_type !== caseType)
      throw AppError.rule('CS_CATEGORY_MISMATCH', `Category ${code} is for ${c.case_type} cases`, {
        categoryCaseType: c.case_type,
      });
    return c;
  }

  private async sla(priority: string, from: Date) {
    const p = await this.db.one<{ first_response_hours: number; resolution_hours: number }>(
      `SELECT first_response_hours, resolution_hours FROM cs.sla_policy WHERE priority = $1`,
      [priority],
    );
    if (!p) throw AppError.rule('CS_NO_SLA', `No SLA policy for priority ${priority}`);
    return {
      firstResponseDueAt: new Date(from.getTime() + p.first_response_hours * HOUR),
      slaDueAt: new Date(from.getTime() + p.resolution_hours * HOUR),
    };
  }

  /** Customer to link: merged customers resolve to the surviving record; anonymised ones are refused. */
  private async linkCustomer(customerId: string, strict: boolean): Promise<string | null> {
    try {
      let r = await this.customers.row(customerId);
      if (r.status === 'merged' && r.merged_into_id) r = await this.customers.row(r.merged_into_id);
      if (r.status === 'anonymised') {
        if (!strict) return null;
        throw AppError.rule('CS_CUSTOMER_ANONYMISED', 'The customer was anonymised');
      }
      return r.id;
    } catch (e) {
      if (!strict && e instanceof AppError && e.status === 404) return null;
      throw e;
    }
  }

  private async userEmail(userId: string) {
    return this.db.one<{ email: string; display_name: string; status: string }>(
      `SELECT email, display_name, status FROM iam."user" WHERE id = $1`,
      [userId],
    );
  }

  /** An assignee must be an active user who can work cases. */
  private async assertAssignable(userId: string) {
    const u = await this.userEmail(userId);
    if (u?.status !== 'active')
      throw AppError.rule('CS_ASSIGNEE_INACTIVE', 'The assignee must be an active user');
    if (!(await this.access.permissionCodes(userId)).includes('cs.case.work'))
      throw AppError.rule('CS_ASSIGNEE_NOT_AGENT', 'The assignee cannot work customer service cases');
  }

  /** The dedicated customer service person (DQ 9.11): the first active CS_AGENT [ASM]. */
  private async defaultAgent(): Promise<string | null> {
    const role = await this.db.one<{ id: string }>(`SELECT id FROM iam.role WHERE code = 'CS_AGENT'`);
    return role ? this.exceptions.userWithRole(role.id, {}) : null;
  }

  private async roleHolder(code: string, t: { legalEntityId: string | null; locationId: string | null }) {
    const role = await this.db.one<{ id: string }>(`SELECT id FROM iam.role WHERE code = $1`, [code]);
    return role ? this.exceptions.userWithRole(role.id, t) : null;
  }

  private async notify(userId: string, templateCode: string, vars: Record<string, string>, caseId: string) {
    const u = await this.userEmail(userId);
    if (!u) return;
    await this.messaging.send({
      templateCode,
      channel: 'email',
      recipient: u.email,
      userId,
      variables: vars,
      relatedType: CASE_SUBJECT,
      relatedId: caseId,
    });
  }

  private async notifyAssigned(c: CaseRow) {
    if (!c.assigned_to || c.assigned_to === RequestContext.userId()) return;
    await this.notify(
      c.assigned_to,
      'CS_CASE_ASSIGNED',
      {
        caseNo: c.case_no,
        caseType: c.case_type,
        priority: c.priority,
        subject: c.subject,
        slaDueAt: c.sla_due_at.toISOString(),
      },
      c.id,
    );
  }

  private async systemNote(caseId: string, note: string) {
    await insertRow(this.db, 'cs.case_note', {
      caseId,
      kind: 'system',
      note,
      authorId: RequestContext.userId(),
    });
  }

  private target(c: CaseRow) {
    return { legalEntityId: c.legal_entity_id, locationId: c.location_id };
  }

  private async visibility(params: unknown[]) {
    return scopeSql(
      await this.access.scopeFilter('cs.case.view'),
      'c.legal_entity_id',
      'c.location_id',
      params,
    );
  }

  private async load(id: string, lock = false): Promise<CaseRow> {
    const p: unknown[] = [id];
    const vis = await this.visibility(p);
    const row = await this.db.one<CaseRow>(
      `SELECT c.* FROM cs."case" c WHERE c.id = $1 AND ${vis}${lock ? ' FOR UPDATE' : ''}`,
      p,
    );
    if (!row) throw AppError.notFound('Case', id);
    return row;
  }

  private async loadForWork(id: string, perm = 'cs.case.work'): Promise<CaseRow> {
    const c = await this.load(id, true);
    await this.access.assert(perm, this.target(c));
    return c;
  }

  private async transition(
    c: CaseRow,
    action: Action,
    extra: Record<string, unknown> = {},
  ): Promise<CaseRow> {
    const r = CaseMachine.transition(c.status, action);
    if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
    const out = await updateRow<CaseRow>(this.db, 'cs."case"', c.id, { status: r.value, ...extra });
    await this.audit.record({
      action: 'state_change',
      subjectType: CASE_SUBJECT,
      subjectId: c.id,
      before: { status: c.status },
      after: { status: r.value, ...extra },
    });
    return out;
  }

  /** Agent work on an open case starts it. */
  private async touch(c: CaseRow): Promise<CaseRow> {
    return c.status === 'open' ? this.transition(c, 'start') : c;
  }

  // ---------- open ----------

  private async open(v: OpenIn): Promise<CaseRow> {
    return this.db.tx(async () => {
      const customerId = v.customerId ? await this.linkCustomer(v.customerId, v.strictCustomer) : null;
      const cat = v.categoryCode ? await this.category(v.categoryCode, v.caseType) : null;
      let legalEntityId: string | null = null;
      if (v.locationId) legalEntityId = (await this.org.location(v.locationId)).legalEntityId;
      const me = RequestContext.userId();
      if (me) await this.access.assert('cs.case.create', { legalEntityId, locationId: v.locationId ?? null });

      let assignedTo = v.assignedTo ?? null;
      if (assignedTo && assignedTo !== me)
        await this.access.assert('cs.case.assign', { legalEntityId, locationId: v.locationId ?? null });
      // [ASM] A case without an explicit assignee goes to its creator when they work cases, otherwise to the
      // dedicated customer service person (DQ 9.11).
      if (!assignedTo && me && (await this.access.can('cs.case.work'))) assignedTo = me;
      assignedTo ??= await this.defaultAgent();
      if (assignedTo) await this.assertAssignable(assignedTo);

      // [ASM] Reviews rated 1 star are high priority; otherwise the category default, else medium.
      const priority =
        v.priority ??
        (v.caseType === 'negative_review' && v.rating === 1 ? 'high' : cat?.default_priority) ??
        'medium';
      // The SLA counts from created_at (the transaction time), so take the clock from the database.
      const now = (await this.db.one<{ t: Date }>(`SELECT now() AS t`))!.t;
      const sla = await this.sla(priority, now);
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('cs.case_seq')::text AS n`);
      const row = await insertRow<CaseRow>(this.db, 'cs."case"', {
        caseNo: `CS-${seq!.n.padStart(6, '0')}`,
        customerId,
        caseType: v.caseType,
        categoryId: cat?.id ?? null,
        source: v.source,
        subject: v.subject,
        description: v.description ?? null,
        relatedType: v.relatedType ?? null,
        relatedId: v.relatedId ?? null,
        legalEntityId,
        locationId: v.locationId ?? null,
        rating: v.rating ?? null,
        reviewSource: v.reviewSource ?? null,
        reviewRef: v.reviewRef ?? null,
        reviewedAt: v.reviewedAt ? new Date(v.reviewedAt) : null,
        priority,
        assignedTo,
        firstResponseDueAt: sla.firstResponseDueAt,
        slaDueAt: sla.slaDueAt,
      });
      await this.systemNote(row.id, `Case opened (${v.source})`);
      if (v.description && v.source !== 'system')
        await insertRow(this.db, 'cs.case_note', {
          caseId: row.id,
          kind: 'inbound',
          channel: v.source === 'review_site' ? null : v.source,
          note: v.description,
          authorId: me,
        });
      await this.audit.record({ action: 'create', subjectType: CASE_SUBJECT, subjectId: row.id, after: row });
      await this.outbox.publish('cs.case.opened', CASE_SUBJECT, row.id, {
        caseNo: row.case_no,
        caseType: row.case_type,
        source: row.source,
        customerId,
        relatedType: row.related_type,
        relatedId: row.related_id,
        priority,
        rating: row.rating,
        assignedTo,
        locationId: row.location_id,
      });
      await this.notifyAssigned(row);
      return row;
    });
  }

  async create(v: S.CaseIn) {
    const row = await this.open({ ...v, strictCustomer: true });
    return this.get(row.id);
  }

  /** POST /cases/reviews: a negative review entered manually with its source and rating [ASM OD-48]. */
  async enterReview(v: S.ReviewIn) {
    const row = await this.open({
      customerId: v.customerId ?? null,
      caseType: 'negative_review',
      source: 'review_site',
      categoryCode: v.categoryCode,
      subject: `${v.rating}-star review on ${v.reviewSource}`,
      description: v.reviewText,
      priority: v.priority,
      locationId: v.locationId,
      assignedTo: v.assignedTo,
      relatedType: v.relatedType,
      relatedId: v.relatedId,
      rating: v.rating,
      reviewSource: v.reviewSource,
      reviewRef: v.reviewRef,
      reviewedAt: v.reviewedAt,
      strictCustomer: true,
    });
    return this.get(row.id);
  }

  /**
   * Public API for other modules and event handlers (failed delivery, RTO, rejected return inspection). One open system
   * case per (type, related document): a repeat adds a note to the open case instead. Returns the case id.
   */
  async openSystemCase(v: SystemCaseIn): Promise<{ id: string; created: boolean }> {
    return this.db.tx(async () => {
      const existing = await this.db.one<CaseRow>(
        `SELECT * FROM cs."case" WHERE source = 'system' AND case_type = $1 AND related_type = $2 AND related_id = $3
           AND status = ANY($4) FOR UPDATE`,
        [v.caseType, v.relatedType, v.relatedId, ACTIVE],
      );
      if (existing) {
        await this.systemNote(existing.id, v.description ?? v.subject);
        return { id: existing.id, created: false };
      }
      const row = await this.open({
        customerId: v.customerId ?? null,
        caseType: v.caseType,
        source: 'system',
        categoryCode: v.categoryCode,
        subject: v.subject,
        description: v.description,
        priority: v.priority,
        locationId: v.locationId ?? null,
        relatedType: v.relatedType,
        relatedId: v.relatedId,
        strictCustomer: false,
      });
      if (v.description) await this.systemNote(row.id, v.description);
      return { id: row.id, created: true };
    });
  }

  /** `om.fulfilment.delivery_failed` / `om.fulfilment.rto_received` (§4.15 b, §6 online order flow). */
  async onFulfilmentEvent(
    kind: 'delivery_failed' | 'rto_received',
    aggregateId: string,
    p: Record<string, unknown>,
  ) {
    const fulfilmentId = str(p.fulfilmentId) ?? aggregateId;
    const ref = str(p.fulfilmentNo) ?? str(p.orderNo) ?? fulfilmentId;
    const attempt = typeof p.attemptNo === 'number' ? ` (attempt ${p.attemptNo})` : '';
    const reason = str(p.reason) ?? str(p.failureReason);
    const text =
      kind === 'delivery_failed'
        ? `Delivery failed for ${ref}${attempt}${reason ? `: ${reason}` : ''}`
        : `Shipment ${ref} returned to origin (RTO received)`;
    return this.openSystemCase({
      caseType: 'delivery_complaint',
      categoryCode: kind === 'delivery_failed' ? 'DELIVERY_FAILED' : 'RTO',
      customerId: str(p.customerId) ?? null,
      relatedType: 'om.fulfilment',
      relatedId: fulfilmentId,
      subject: text.slice(0, 200),
      description: text,
      locationId: str(p.locationId) ?? null,
    });
  }

  /** `cs.case.opened{negative_review}` raises a CTL `negative_review` exception owned by the case assignee (§6.15). */
  async raiseReviewException(caseId: string) {
    return this.db.tx(async () => {
      const c = await this.db.one<CaseRow>(`SELECT * FROM cs."case" WHERE id = $1 FOR UPDATE`, [caseId]);
      if (c?.case_type !== 'negative_review' || c.exception_id || !ACTIVE.includes(c.status)) return null;
      const ex = await this.exceptions.raise({
        exceptionType: 'negative_review',
        sourceType: CASE_SUBJECT,
        sourceId: c.id,
        title: `${c.rating}-star review on ${c.review_source ?? 'unknown source'} (case ${c.case_no})`,
        ownerUserId: c.assigned_to,
        legalEntityId: c.legal_entity_id,
        locationId: c.location_id,
        data: {
          caseNo: c.case_no,
          rating: c.rating,
          reviewSource: c.review_source,
          customerId: c.customer_id,
        },
      });
      await updateRow(this.db, 'cs."case"', c.id, { exceptionId: ex.id });
      await this.systemNote(c.id, `Exception ${String(ex.exceptionNo)} raised`);
      return ex.id;
    });
  }

  // ---------- read ----------

  async list(q: z.infer<typeof S.ListQuery>) {
    const p: unknown[] = [];
    const where = [await this.visibility(p)];
    if (q.status === 'active') where.push(`c.status IN ('open','in_progress')`);
    else if (q.status) where.push(`c.status = $${p.push(q.status)}`);
    if (q.caseType) where.push(`c.case_type = $${p.push(q.caseType)}`);
    if (q.assignedTo) where.push(`c.assigned_to = $${p.push(q.assignedTo)}`);
    if (q.mine) where.push(`c.assigned_to = $${p.push(RequestContext.userId())}`);
    if (q.unassigned) where.push(`c.assigned_to IS NULL`);
    if (q.breached) where.push(`c.status IN ('open','in_progress') AND c.sla_due_at < now()`);
    if (q.customerId) where.push(`c.customer_id = $${p.push(q.customerId)}`);
    if (q.relatedId) where.push(`c.related_id = $${p.push(q.relatedId)}`);
    if (q.locationId) where.push(`c.location_id = $${p.push(q.locationId)}`);
    p.push(q.limit);
    const rows = await this.db.query(
      `SELECT c.*, cat.code AS category_code, u.display_name AS assignee_name,
              (c.status IN ('open','in_progress') AND c.sla_due_at < now()) AS overdue
       FROM cs."case" c LEFT JOIN cs.case_category cat ON cat.id = c.category_id
       LEFT JOIN iam."user" u ON u.id = c.assigned_to
       WHERE ${where.join(' AND ')} ORDER BY c.sla_due_at, c.created_at LIMIT $${p.length}`,
      p,
    );
    return toApiAll(rows);
  }

  async get(id: string) {
    const c = await this.load(id);
    // Sequential on purpose: inside a transaction all queries share one connection.
    const notes = await this.db.query(
      `SELECT n.*, u.display_name AS author_name, m.status AS message_status FROM cs.case_note n
       LEFT JOIN iam."user" u ON u.id = n.author_id LEFT JOIN msg.message m ON m.id = n.message_id
       WHERE n.case_id = $1 ORDER BY n.created_at, n.id`,
      [id],
    );
    const attachments = await this.files.attachments(CASE_SUBJECT, id);
    const cat = c.category_id
      ? await this.db.one<{ code: string; name: string }>(
          `SELECT code, name FROM cs.case_category WHERE id = $1`,
          [c.category_id],
        )
      : undefined;
    const customer = c.customer_id ? await this.customers.row(c.customer_id) : undefined;
    return {
      ...toApi(c),
      categoryCode: cat?.code ?? null,
      categoryName: cat?.name ?? null,
      // Masked view only: unmasked details stay behind CRM's audited PII endpoint.
      customer: customer ? this.customers.view(customer, false) : null,
      overdue: ACTIVE.includes(c.status) && c.sla_due_at.getTime() < Date.now(),
      notes: toApiAll(notes),
      attachments,
      allowedActions: CaseMachine.allowedActions(c.status),
    };
  }

  // ---------- work ----------

  async update(id: string, v: z.infer<typeof S.CasePatch>, expectedVersion?: number) {
    return this.db.tx(async () => {
      const c = await this.loadForWork(id);
      if (!ACTIVE.includes(c.status)) throw AppError.rule('CS_CASE_NOT_ACTIVE', `Case is ${c.status}`);
      const patch: Record<string, unknown> = {};
      if (v.categoryCode !== undefined)
        patch.categoryId = v.categoryCode ? (await this.category(v.categoryCode, c.case_type)).id : null;
      if (v.subject !== undefined) patch.subject = v.subject;
      if (v.description !== undefined) patch.description = v.description;
      if (v.priority && v.priority !== c.priority) {
        // SLA timers restart from the case's opening time with the new priority's hours.
        const sla = await this.sla(v.priority, c.created_at);
        Object.assign(patch, {
          priority: v.priority,
          firstResponseDueAt: sla.firstResponseDueAt,
          slaDueAt: sla.slaDueAt,
          slaBreachedAt: sla.slaDueAt.getTime() > Date.now() ? null : c.sla_breached_at,
        });
      }
      const out = await updateRow<CaseRow>(this.db, 'cs."case"', id, patch, expectedVersion);
      await this.audit.record({
        action: 'update',
        subjectType: CASE_SUBJECT,
        subjectId: id,
        before: { priority: c.priority, categoryId: c.category_id, subject: c.subject },
        after: patch,
      });
      return this.get(out.id);
    });
  }

  /** Assign: supervisors (cs.case.assign) assign anyone who can work cases; an agent may take a case for themselves. */
  async assign(id: string, v: z.infer<typeof S.AssignIn>) {
    return this.db.tx(async () => {
      const c = await this.load(id, true);
      const me = RequestContext.userId();
      if (v.userId === me) await this.access.assert('cs.case.work', this.target(c));
      else await this.access.assert('cs.case.assign', this.target(c));
      if (!ACTIVE.includes(c.status)) throw AppError.rule('CS_CASE_NOT_ACTIVE', `Case is ${c.status}`);
      if (v.userId === c.assigned_to) return this.get(id);
      await this.assertAssignable(v.userId);
      const out = await updateRow<CaseRow>(this.db, 'cs."case"', id, { assignedTo: v.userId });
      const u = await this.userEmail(v.userId);
      await this.systemNote(id, `Assigned to ${u?.display_name ?? v.userId}${v.note ? `: ${v.note}` : ''}`);
      await this.audit.record({
        action: 'update',
        subjectType: CASE_SUBJECT,
        subjectId: id,
        before: { assignedTo: c.assigned_to },
        after: { assignedTo: v.userId, note: v.note },
      });
      await this.outbox.publish('cs.case.assigned', CASE_SUBJECT, id, {
        caseNo: c.case_no,
        caseType: c.case_type,
        from: c.assigned_to,
        to: v.userId,
      });
      await this.notifyAssigned(out);
      return this.get(id);
    });
  }

  async addNote(id: string, v: z.infer<typeof S.NoteIn>) {
    return this.db.tx(async () => {
      const c = await this.loadForWork(id);
      if (c.status === 'closed') throw AppError.rule('CS_CASE_NOT_ACTIVE', 'Case is closed');
      await insertRow(this.db, 'cs.case_note', {
        caseId: id,
        kind: v.kind,
        channel: v.channel ?? null,
        note: v.note,
        isCustomerVisible: v.kind === 'inbound',
        authorId: RequestContext.userId(),
      });
      if (ACTIVE.includes(c.status)) await this.touch(c);
      return this.get(id);
    });
  }

  /** Reply to the customer through PLT msg (transactional template CS_CASE_REPLY) on WhatsApp or e-mail. */
  async reply(id: string, v: z.infer<typeof S.ReplyIn>) {
    return this.db.tx(async () => {
      const c = await this.loadForWork(id);
      if (!ACTIVE.includes(c.status)) throw AppError.rule('CS_CASE_NOT_ACTIVE', `Case is ${c.status}`);
      if (!c.customer_id) throw AppError.rule('CS_NO_CUSTOMER', 'The case has no customer to reply to');
      const contact = await this.customers.contact(c.customer_id);
      const channel = v.channel ?? contact.preferredChannel;
      const recipient = channel === 'email' ? contact.email : contact.phone;
      if (!recipient)
        throw AppError.rule(
          'CS_NO_CONTACT',
          `The customer has no ${channel === 'email' ? 'e-mail' : 'phone'}`,
          {
            channel,
          },
        );
      const msg = await this.messaging.send({
        templateCode: 'CS_CASE_REPLY',
        channel,
        recipient,
        customerId: c.customer_id,
        variables: { firstName: contact.firstName ?? 'there', caseNo: c.case_no, message: v.message },
        relatedType: CASE_SUBJECT,
        relatedId: id,
      });
      await insertRow(this.db, 'cs.case_note', {
        caseId: id,
        kind: 'outbound',
        channel,
        note: v.message,
        isCustomerVisible: true,
        messageId: msg.id,
        authorId: RequestContext.userId(),
      });
      await this.touch(c);
      if (!c.first_response_at) await updateRow(this.db, 'cs."case"', id, { firstResponseAt: new Date() });
      return this.get(id);
    });
  }

  async attach(id: string, v: z.infer<typeof S.AttachmentIn>) {
    return this.db.tx(async () => {
      const c = await this.loadForWork(id);
      if (c.status === 'closed') throw AppError.rule('CS_CASE_NOT_ACTIVE', 'Case is closed');
      await this.files.attach({
        fileId: v.fileId,
        subjectType: CASE_SUBJECT,
        subjectId: id,
        purpose: 'other',
        caption: v.caption,
        sortOrder: 0,
      });
      return this.files.attachments(CASE_SUBJECT, id);
    });
  }

  private async resolveInternal(c: CaseRow, note: string, action: 'resolve' | 'close'): Promise<CaseRow> {
    const now = new Date();
    const extra: Record<string, unknown> = {
      resolutionNote: note,
      resolvedAt: now,
      resolvedBy: RequestContext.userId(),
    };
    if (action === 'close') extra.closedAt = now;
    const out = await this.transition(c, action, extra);
    await this.systemNote(c.id, `Resolved: ${note}`);
    await this.outbox.publish('cs.case.resolved', CASE_SUBJECT, c.id, {
      caseNo: c.case_no,
      caseType: c.case_type,
      customerId: c.customer_id,
      categoryId: c.category_id,
      relatedType: c.related_type,
      relatedId: c.related_id,
      resolutionMinutes: Math.round((now.getTime() - c.created_at.getTime()) / 60_000),
      slaBreached: c.sla_due_at.getTime() < now.getTime(),
    });
    // The negative_review exception follows its case (§6.15: resolution reason + note).
    if (c.exception_id)
      await this.exceptions.resolveForSource('negative_review', CASE_SUBJECT, c.id, 'FIXED', note);
    return out;
  }

  /** §4.15 (c): a resolution note is mandatory. */
  async resolve(id: string, v: z.infer<typeof S.ResolveIn>) {
    return this.db.tx(async () => {
      const c = await this.loadForWork(id);
      await this.resolveInternal(c, v.resolutionNote, 'resolve');
      return this.get(id);
    });
  }

  /** Close a resolved case, or resolve and close in one step when a resolution note is given. */
  async close(id: string, v: z.infer<typeof S.CloseIn>) {
    return this.db.tx(async () => {
      const c = await this.loadForWork(id, 'cs.case.close');
      if (c.status === 'resolved') {
        await this.transition(c, 'close', { closedAt: new Date() });
      } else {
        const ok = CaseMachine.transition(c.status, 'close');
        if (!ok.ok) throw AppError.conflict(ok.code, ok.message, ok.details);
        if (!v.resolutionNote)
          throw AppError.rule(
            'CS_RESOLUTION_NOTE_REQUIRED',
            'A case cannot be closed without a resolution note',
          );
        await this.resolveInternal(c, v.resolutionNote, 'close');
      }
      await this.outbox.publish('cs.case.closed', CASE_SUBJECT, id, {
        caseNo: c.case_no,
        caseType: c.case_type,
      });
      return this.get(id);
    });
  }

  async reopen(id: string, v: z.infer<typeof S.ReopenIn>) {
    return this.db.tx(async () => {
      const c = await this.loadForWork(id, 'cs.case.close');
      await this.transition(c, 'reopen', { resolutionNote: null, resolvedAt: null, resolvedBy: null });
      await this.systemNote(id, `Reopened: ${v.note}`);
      return this.get(id);
    });
  }

  // ---------- SLA ----------

  /**
   * Job: active cases past their SLA are flagged once, a system note is added, `cs.case.sla_breached` is published,
   * and the assignee and the supervising E-commerce Manager (ECOM_OPS) are e-mailed. The case stays open.
   */
  async flagSlaBreaches(): Promise<number> {
    const rows = await this.db.query<CaseRow & { assignee_name: string | null }>(
      `SELECT c.*, u.display_name AS assignee_name FROM cs."case" c LEFT JOIN iam."user" u ON u.id = c.assigned_to
       WHERE c.status IN ('open','in_progress') AND c.sla_breached_at IS NULL AND c.sla_due_at < now()
       ORDER BY c.sla_due_at LIMIT 500`,
    );
    let n = 0;
    for (const c of rows) {
      await this.db.tx(async () => {
        const upd = await this.db.query(
          `UPDATE cs."case" SET sla_breached_at = now() WHERE id = $1 AND sla_breached_at IS NULL RETURNING id`,
          [c.id],
        );
        if (!upd.length) return;
        n++;
        await this.systemNote(c.id, `SLA breached (due ${c.sla_due_at.toISOString()})`);
        const supervisor = await this.roleHolder('ECOM_OPS', this.target(c));
        await this.outbox.publish('cs.case.sla_breached', CASE_SUBJECT, c.id, {
          caseNo: c.case_no,
          caseType: c.case_type,
          assignedTo: c.assigned_to,
          supervisorUserId: supervisor,
          slaDueAt: c.sla_due_at.toISOString(),
        });
        const vars = {
          caseNo: c.case_no,
          caseType: c.case_type,
          assignee: c.assignee_name ?? 'nobody',
          slaDueAt: c.sla_due_at.toISOString(),
          subject: c.subject,
        };
        for (const to of new Set([c.assigned_to, supervisor].filter((x): x is string => !!x)))
          await this.notify(to, 'CS_CASE_SLA_BREACHED', vars, c.id);
      });
    }
    return n;
  }

  // ---------- configuration ----------

  categories() {
    return this.db.query(`SELECT * FROM cs.case_category ORDER BY case_type, code`).then(toApiAll);
  }

  async createCategory(v: z.infer<typeof S.CategoryIn>) {
    return this.db.tx(async () => {
      const dup = await this.db.one(`SELECT 1 FROM cs.case_category WHERE code = $1`, [v.code]);
      if (dup) throw AppError.conflict('CS_CATEGORY_EXISTS', `Category ${v.code} exists`);
      const row = await insertRow(this.db, 'cs.case_category', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'cs.case_category',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async updateCategory(code: string, v: z.infer<typeof S.CategoryPatch>) {
    return this.db.tx(async () => {
      const before = await this.db.one<{ id: string }>(`SELECT * FROM cs.case_category WHERE code = $1`, [
        code,
      ]);
      if (!before) throw AppError.notFound('Category', code);
      const out = await updateRow(this.db, 'cs.case_category', before.id, v);
      await this.audit.record({
        action: 'update',
        subjectType: 'cs.case_category',
        subjectId: before.id,
        before,
        after: out,
      });
      return toApi(out);
    });
  }

  slaPolicies() {
    return this.db
      .query(
        `SELECT * FROM cs.sla_policy ORDER BY array_position(ARRAY['urgent','high','medium','low'], priority)`,
      )
      .then(toApiAll);
  }

  /** New SLA hours apply to cases opened afterwards. */
  async updateSla(priority: S.Priority, v: z.infer<typeof S.SlaPatch>) {
    return this.db.tx(async () => {
      const before = await this.db.one<{ id: string }>(`SELECT * FROM cs.sla_policy WHERE priority = $1`, [
        priority,
      ]);
      if (!before) throw AppError.notFound('SLA policy', priority);
      const out = await updateRow(this.db, 'cs.sla_policy', before.id, v);
      await this.audit.record({
        action: 'update',
        subjectType: 'cs.sla_policy',
        subjectId: before.id,
        before,
        after: out,
      });
      return toApi(out);
    });
  }

  // ---------- reports (§4.15 e) ----------

  private range(q: z.infer<typeof S.ReportQuery>, col: string, p: unknown[]) {
    const w: string[] = [];
    if (q.from) w.push(`${col} >= ($${p.push(q.from)}::date::timestamp AT TIME ZONE 'Asia/Kolkata')`);
    if (q.to) w.push(`${col} < (($${p.push(q.to)}::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`);
    return w;
  }

  /** Open cases by age bucket and type. */
  async openByAge() {
    const p: unknown[] = [];
    const vis = await this.visibility(p);
    return toApiAll(
      await this.db.query(
        `SELECT c.case_type,
                count(*) FILTER (WHERE now() - c.created_at < interval '1 day')::int AS under_1d,
                count(*) FILTER (WHERE now() - c.created_at >= interval '1 day' AND now() - c.created_at < interval '3 days')::int AS d1_3,
                count(*) FILTER (WHERE now() - c.created_at >= interval '3 days' AND now() - c.created_at < interval '7 days')::int AS d3_7,
                count(*) FILTER (WHERE now() - c.created_at >= interval '7 days')::int AS over_7d,
                count(*) FILTER (WHERE c.sla_due_at < now())::int AS past_sla,
                count(*)::int AS total
         FROM cs."case" c WHERE c.status IN ('open','in_progress') AND ${vis}
         GROUP BY c.case_type ORDER BY c.case_type`,
        p,
      ),
    );
  }

  /** Resolution time (hours) by type for cases resolved in the period. */
  async resolutionTime(q: z.infer<typeof S.ReportQuery>) {
    const p: unknown[] = [];
    const where = [
      await this.visibility(p),
      'c.resolved_at IS NOT NULL',
      ...this.range(q, 'c.resolved_at', p),
    ];
    return toApiAll(
      await this.db.query(
        `SELECT c.case_type, count(*)::int AS resolved,
                round(avg(extract(epoch FROM c.resolved_at - c.created_at) / 3600)::numeric, 2)::text AS avg_hours,
                round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM c.resolved_at - c.created_at) / 3600))::numeric, 2)::text AS median_hours,
                count(*) FILTER (WHERE c.resolved_at > c.sla_due_at)::int AS resolved_after_sla
         FROM cs."case" c WHERE ${where.join(' AND ')} GROUP BY c.case_type ORDER BY c.case_type`,
        p,
      ),
    );
  }

  /** Complaint reasons: cases opened in the period by category. */
  async reasons(q: z.infer<typeof S.ReportQuery>) {
    const p: unknown[] = [];
    const where = [await this.visibility(p), ...this.range(q, 'c.created_at', p)];
    return toApiAll(
      await this.db.query(
        `SELECT c.case_type, coalesce(cat.code, 'UNCATEGORISED') AS category_code, cat.name AS category_name,
                count(*)::int AS cases, count(*) FILTER (WHERE c.status IN ('open','in_progress'))::int AS open
         FROM cs."case" c LEFT JOIN cs.case_category cat ON cat.id = c.category_id
         WHERE ${where.join(' AND ')} GROUP BY c.case_type, cat.code, cat.name ORDER BY cases DESC, category_code`,
        p,
      ),
    );
  }
}
