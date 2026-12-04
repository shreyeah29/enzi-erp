import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CaseService } from '../src/modules/cs/index.js';
import { OutboxService } from '../src/platform/outbox/outbox.service.js';
import { caseEvents, csApi, customer, upload } from './support/cs.js';
import { Harness, type Fixture } from './support/harness.js';

type User = Awaited<ReturnType<Harness['user']>>;

const h = new Harness();
let fx: Fixture;
let agent: User;
let agent2: User;
let ecom: User;
let crm: User;
let mumStaff: User;
let delStaff: User;
let custId: string;

beforeAll(async () => {
  await h.start();
  fx = await h.org();
  agent = await h.user([{ role: 'CS_AGENT' }]);
  agent2 = await h.user([{ role: 'CS_AGENT' }]);
  ecom = await h.user([{ role: 'ECOM_OPS' }]);
  crm = await h.user([{ role: 'CRM_MANAGER' }]);
  mumStaff = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: fx.locations.mum }]);
  delStaff = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: fx.locations.del }]);
  custId = await customer(h, crm);
});
afterAll(() => h.stop());

async function openCase(user: User, extra: Record<string, unknown> = {}) {
  const res = await h
    .http()
    .post(csApi('/cases'))
    .set(user.auth)
    .send({
      customerId: custId,
      caseType: 'delivery_complaint',
      source: 'phone',
      categoryCode: 'DAMAGED',
      subject: 'Parcel arrived torn',
      description: 'Customer called: the leggings arrived with a torn seam.',
      relatedType: 'om.order',
      relatedId: randomUUID(),
      ...extra,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as Record<string, unknown> & { id: string; caseNo: string };
}

describe('CS cases', () => {
  it('opens a case linked to a customer and an order, works it with notes, replies and attachments, and resolves only with a note', async () => {
    const c = await openCase(agent);
    expect(c.caseNo).toMatch(/^CS-\d{6}$/);
    expect(c.status).toBe('open');
    expect(c.assignedTo).toBe(agent.id); // creator who works cases
    expect(c.priority).toBe('high'); // DAMAGED category default
    expect((c.customer as { id: string; piiMasked: boolean }).piiMasked).toBe(true);
    const sla = new Date(c.slaDueAt as string).getTime() - new Date(c.createdAt as string).getTime();
    expect(sla).toBe(24 * 3_600_000); // high: 24 h to resolve
    expect((c.notes as { kind: string }[]).map((n) => n.kind)).toEqual(['system', 'inbound']);

    const events = await caseEvents(h, c.id);
    expect(events.map((e) => e.event_type)).toEqual(['cs.case.opened']);
    expect(events[0]!.payload).toMatchObject({ caseType: 'delivery_complaint', customerId: custId });

    // category must match the case type
    await h
      .http()
      .post(csApi('/cases'))
      .set(agent.auth)
      .send({
        customerId: custId,
        caseType: 'order_query',
        source: 'email',
        categoryCode: 'DAMAGED',
        subject: 'x',
      })
      .expect(422);
    // unknown customer
    await h
      .http()
      .post(csApi('/cases'))
      .set(agent.auth)
      .send({ customerId: randomUUID(), caseType: 'other', source: 'email', subject: 'x' })
      .expect(404);

    // internal note moves the case to in_progress
    const noted = await h
      .http()
      .post(csApi(`/cases/${c.id}/notes`))
      .set(agent.auth)
      .send({ note: 'Asked the warehouse for packing photos' })
      .expect(200);
    expect(noted.body.status).toBe('in_progress');

    // reply to the customer through PLT msg (preferred channel WhatsApp)
    const replied = await h
      .http()
      .post(csApi(`/cases/${c.id}/replies`))
      .set(agent.auth)
      .send({ message: 'Sorry about this. A replacement is on its way.' })
      .expect(200);
    expect(replied.body.firstResponseAt).toBeTruthy();
    const out = (replied.body.notes as { kind: string; messageId: string; channel: string }[]).find(
      (n) => n.kind === 'outbound',
    )!;
    expect(out.channel).toBe('whatsapp');
    const msg = await h.db.one<{ status: string; rendered_body: string; customer_id: string }>(
      `SELECT status, rendered_body, customer_id FROM msg.message WHERE id = $1`,
      [out.messageId],
    );
    expect(msg?.status).toBe('queued');
    expect(msg?.customer_id).toBe(custId);
    expect(msg?.rendered_body).toContain(c.caseNo);
    expect(msg?.rendered_body).toContain('replacement is on its way');
    // e-mail reply too
    await h
      .http()
      .post(csApi(`/cases/${c.id}/replies`))
      .set(agent.auth)
      .send({ message: 'Tracking to follow.', channel: 'email' })
      .expect(200);

    // attachment through PLT doc
    const fileId = await upload(h, agent);
    const att = await h
      .http()
      .post(csApi(`/cases/${c.id}/attachments`))
      .set(agent.auth)
      .send({ fileId, caption: 'Customer photo' })
      .expect(200);
    expect(att.body).toHaveLength(1);
    expect(att.body[0].subjectType).toBe('cs.case');

    // §4.15 (c): no resolution note, no resolution / closure
    await h
      .http()
      .post(csApi(`/cases/${c.id}/resolve`))
      .set(agent.auth)
      .send({})
      .expect(400);
    await h
      .http()
      .post(csApi(`/cases/${c.id}/resolve`))
      .set(agent.auth)
      .send({ resolutionNote: '   ' })
      .expect(400);
    const noNote = await h
      .http()
      .post(csApi(`/cases/${c.id}/close`))
      .set(agent.auth)
      .send({})
      .expect(422);
    expect(noNote.body.code).toBe('CS_RESOLUTION_NOTE_REQUIRED');

    const resolved = await h
      .http()
      .post(csApi(`/cases/${c.id}/resolve`))
      .set(agent.auth)
      .send({ resolutionNote: 'Replacement shipped, customer confirmed.' })
      .expect(200);
    expect(resolved.body.status).toBe('resolved');
    expect(resolved.body.allowedActions).toEqual(['close', 'reopen']);
    const closed = await h
      .http()
      .post(csApi(`/cases/${c.id}/close`))
      .set(agent.auth)
      .send({})
      .expect(200);
    expect(closed.body.status).toBe('closed');
    await h
      .http()
      .post(csApi(`/cases/${c.id}/reopen`))
      .set(agent.auth)
      .send({ note: 'again' })
      .expect(409);
    await h
      .http()
      .post(csApi(`/cases/${c.id}/notes`))
      .set(agent.auth)
      .send({ note: 'late' })
      .expect(422);

    const types = (await caseEvents(h, c.id)).map((e) => e.event_type);
    expect(types).toEqual(['cs.case.opened', 'cs.case.resolved', 'cs.case.closed']);

    // notes are append-only
    await expect(
      h.db.query(`UPDATE cs.case_note SET note = 'x' WHERE case_id = $1`, [c.id]),
    ).rejects.toThrow();
  });

  it('closes an unresolved case in one step when a resolution note is given', async () => {
    const c = await openCase(agent, { caseType: 'order_query', categoryCode: 'ORDER_STATUS' });
    expect(c.priority).toBe('low');
    const closed = await h
      .http()
      .post(csApi(`/cases/${c.id}/close`))
      .set(agent.auth)
      .send({ resolutionNote: 'Told the customer the dispatch date.' })
      .expect(200);
    expect(closed.body.status).toBe('closed');
    expect(closed.body.resolutionNote).toBe('Told the customer the dispatch date.');
    expect((await caseEvents(h, c.id)).map((e) => e.event_type)).toEqual([
      'cs.case.opened',
      'cs.case.resolved',
      'cs.case.closed',
    ]);
  });

  it('priority change restarts the SLA from the opening time', async () => {
    const c = await openCase(agent);
    const res = await h
      .http()
      .patch(csApi(`/cases/${c.id}`))
      .set(agent.auth)
      .send({ priority: 'urgent' })
      .expect(200);
    expect(new Date(res.body.slaDueAt).getTime() - new Date(c.createdAt as string).getTime()).toBe(
      8 * 3_600_000,
    );
  });
});

describe('Negative reviews (OD-48 manual entry, §6.15)', () => {
  it('a negative review opens a case and raises a negative_review exception owned by the assignee; resolving the case resolves it', async () => {
    const res = await h.http().post(csApi('/cases/reviews')).set(agent.auth).send({
      customerId: custId,
      reviewSource: 'google',
      rating: 2,
      reviewText: 'The colour faded after one wash.',
      reviewRef: 'https://reviews.example/abc',
      categoryCode: 'PRODUCT_QUALITY',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const c = res.body;
    expect(c).toMatchObject({
      caseType: 'negative_review',
      source: 'review_site',
      rating: 2,
      reviewSource: 'google',
      assignedTo: agent.id,
    });
    const opened = (await caseEvents(h, c.id))[0]!;
    expect(opened.event_type).toBe('cs.case.opened');
    expect(opened.payload.caseType).toBe('negative_review');

    await h.drainEvents();
    const after = await h
      .http()
      .get(csApi(`/cases/${c.id}`))
      .set(agent.auth)
      .expect(200);
    expect(after.body.exceptionId).toBeTruthy();
    const ex = await h.db.one<{
      exception_type: string;
      source_type: string;
      source_id: string;
      owner_user_id: string;
      deadline_at: Date;
      status: string;
    }>(`SELECT * FROM ctl.exception WHERE id = $1`, [after.body.exceptionId]);
    expect(ex).toMatchObject({
      exception_type: 'negative_review',
      source_type: 'cs.case',
      source_id: c.id,
      owner_user_id: agent.id,
      status: 'open',
    });
    // deadline from the CTL rule (24 h)
    expect(ex!.deadline_at.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    // the owner sees it in the exception register
    const mine = await h.http().get('/api/v1/admin/ctl/exceptions?mine=true').set(agent.auth).expect(200);
    expect(mine.body.some((e: { id: string }) => e.id === after.body.exceptionId)).toBe(true);

    // re-running the handler does not raise a second exception
    await h.app.get(CaseService).raiseReviewException(c.id);
    const n = await h.db.one<{ n: string }>(
      `SELECT count(*) AS n FROM ctl.exception WHERE source_type = 'cs.case' AND source_id = $1`,
      [c.id],
    );
    expect(Number(n!.n)).toBe(1);

    await h
      .http()
      .post(csApi(`/cases/${c.id}/resolve`))
      .set(agent.auth)
      .send({ resolutionNote: 'Replaced the item; customer updated the review.' })
      .expect(200);
    const exAfter = await h.db.one<{ status: string; resolution_note: string }>(
      `SELECT status, resolution_note FROM ctl.exception WHERE id = $1`,
      [after.body.exceptionId],
    );
    expect(exAfter).toEqual({
      status: 'resolved',
      resolution_note: 'Replaced the item; customer updated the review.',
    });
  });

  it('a one-star review with no known customer is high priority and still raises the exception', async () => {
    const res = await h
      .http()
      .post(csApi('/cases/reviews'))
      .set(agent.auth)
      .send({
        reviewSource: 'marketplace',
        rating: 1,
        reviewText: 'Wrong size sent.',
        locationId: fx.locations.mum,
      })
      .expect(201);
    expect(res.body.priority).toBe('high');
    expect(res.body.customerId).toBeNull();
    expect(res.body.legalEntityId).toBe(fx.legalEntities.in);
    await h.drainEvents();
    const after = await h
      .http()
      .get(csApi(`/cases/${res.body.id}`))
      .set(agent.auth)
      .expect(200);
    expect(after.body.exceptionId).toBeTruthy();
    // no customer, so no reply is possible
    const r = await h
      .http()
      .post(csApi(`/cases/${res.body.id}/replies`))
      .set(agent.auth)
      .send({ message: 'hi' })
      .expect(422);
    expect(r.body.code).toBe('CS_NO_CUSTOMER');
    // rating out of range
    await h
      .http()
      .post(csApi('/cases/reviews'))
      .set(agent.auth)
      .send({ reviewSource: 'google', rating: 6, reviewText: 'x' })
      .expect(400);
  });
});

describe('SLA breach job', () => {
  it('flags each overdue case once, publishes cs.case.sla_breached and e-mails the assignee and the supervisor', async () => {
    const c = await openCase(agent);
    await h.db.query(`UPDATE cs."case" SET sla_due_at = now() - interval '1 minute' WHERE id = $1`, [c.id]);
    const r1 = await h.runJob('cs.case_sla_breach');
    expect(Number(r1.breached)).toBeGreaterThanOrEqual(1);
    const row = await h.db.one<{ sla_breached_at: Date | null; status: string }>(
      `SELECT sla_breached_at, status FROM cs."case" WHERE id = $1`,
      [c.id],
    );
    expect(row!.sla_breached_at).toBeTruthy();
    expect(row!.status).toBe('open'); // stays open

    const ev = (await caseEvents(h, c.id)).filter((e) => e.event_type === 'cs.case.sla_breached');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload.assignedTo).toBe(agent.id);
    expect(ev[0]!.payload.supervisorUserId).toBeTruthy();
    const mails = await h.db.query<{ user_id: string }>(
      `SELECT m.user_id FROM msg.message m JOIN msg.template t ON t.id = m.template_id
       WHERE t.code = 'CS_CASE_SLA_BREACHED' AND m.related_id = $1`,
      [c.id],
    );
    expect(mails.map((m) => m.user_id)).toContain(agent.id);
    expect(mails.length).toBe(2);

    const listed = await h.http().get(csApi('/cases?breached=true')).set(agent.auth).expect(200);
    expect(listed.body.some((x: { id: string }) => x.id === c.id)).toBe(true);

    // second run: not flagged again
    await h.runJob('cs.case_sla_breach');
    expect((await caseEvents(h, c.id)).filter((e) => e.event_type === 'cs.case.sla_breached')).toHaveLength(
      1,
    );

    const age = await h.http().get(csApi('/reports/open-by-age')).set(ecom.auth).expect(200);
    expect(
      age.body.find((x: { caseType: string }) => x.caseType === 'delivery_complaint').pastSla,
    ).toBeGreaterThan(0);
  });
});

describe('Automatic cases from OMS fulfilment events', () => {
  it('a failed delivery opens one system case per fulfilment; repeats and RTO add notes', async () => {
    const fulfilmentId = randomUUID();
    const outbox = h.app.get(OutboxService);
    const publish = (type: string, payload: Record<string, unknown>) =>
      h.db.tx(() => outbox.publish(type, 'om.fulfilment', fulfilmentId, payload));
    await publish('om.fulfilment.delivery_failed', {
      fulfilmentId,
      fulfilmentNo: 'FUL-1',
      customerId: custId,
      attemptNo: 1,
      reason: 'Customer not available',
    });
    await h.drainEvents();
    const list = await h
      .http()
      .get(csApi(`/cases?relatedId=${fulfilmentId}`))
      .set(agent.auth)
      .expect(200);
    expect(list.body).toHaveLength(1);
    const c = list.body[0];
    expect(c).toMatchObject({
      source: 'system',
      caseType: 'delivery_complaint',
      categoryCode: 'DELIVERY_FAILED',
      customerId: custId,
      relatedType: 'om.fulfilment',
      priority: 'high',
    });
    expect(c.assignedTo).toBeTruthy(); // the dedicated CS person

    await publish('om.fulfilment.delivery_failed', { fulfilmentId, customerId: custId, attemptNo: 2 });
    await publish('om.fulfilment.rto_received', { fulfilmentId, customerId: custId });
    await h.drainEvents();
    const again = await h
      .http()
      .get(csApi(`/cases?relatedId=${fulfilmentId}`))
      .set(agent.auth)
      .expect(200);
    expect(again.body).toHaveLength(1);
    const detail = await h
      .http()
      .get(csApi(`/cases/${c.id}`))
      .set(agent.auth)
      .expect(200);
    const notes = (detail.body.notes as { note: string }[]).map((n) => n.note).join('\n');
    expect(notes).toContain('attempt 2');
    expect(notes).toContain('RTO');
  });
});

describe('CS permissions and scope (§11.3 "CS cases, reviews")', () => {
  it('store staff view cases of their own store only and cannot work them; only supervisors assign others', async () => {
    const mumCase = await openCase(agent, { locationId: fx.locations.mum, relatedType: 'pos.sale' });
    const delCase = await openCase(agent, { locationId: fx.locations.del, relatedType: 'pos.sale' });
    const globalCase = await openCase(agent);

    await h
      .http()
      .get(csApi(`/cases/${mumCase.id}`))
      .set(mumStaff.auth)
      .expect(200);
    await h
      .http()
      .get(csApi(`/cases/${delCase.id}`))
      .set(mumStaff.auth)
      .expect(404);
    await h
      .http()
      .get(csApi(`/cases/${globalCase.id}`))
      .set(mumStaff.auth)
      .expect(404);
    await h
      .http()
      .get(csApi(`/cases/${delCase.id}`))
      .set(delStaff.auth)
      .expect(200);
    const list = await h.http().get(csApi('/cases?limit=500')).set(mumStaff.auth).expect(200);
    const ids = list.body.map((x: { id: string }) => x.id);
    expect(ids).toContain(mumCase.id);
    expect(ids).not.toContain(delCase.id);
    expect(ids).not.toContain(globalCase.id);
    expect(list.body.every((x: { locationId: string }) => x.locationId === fx.locations.mum)).toBe(true);

    // store staff: view only
    await h
      .http()
      .post(csApi('/cases'))
      .set(mumStaff.auth)
      .send({ customerId: custId, caseType: 'other', source: 'phone', subject: 'x' })
      .expect(403);
    await h
      .http()
      .post(csApi(`/cases/${mumCase.id}/notes`))
      .set(mumStaff.auth)
      .send({ note: 'x' })
      .expect(403);
    await h
      .http()
      .post(csApi('/cases/reviews'))
      .set(crm.auth)
      .send({ reviewSource: 'g', rating: 1, reviewText: 'x' })
      .expect(403);
    await h.http().get(csApi('/reports/open-by-age')).set(mumStaff.auth).expect(403);

    // an agent can take a case but not hand it to someone else; the supervisor can
    const deny = await h
      .http()
      .post(csApi(`/cases/${globalCase.id}/assign`))
      .set(agent.auth)
      .send({ userId: agent2.id })
      .expect(403);
    expect(deny.body.code).toBe('FORBIDDEN');
    const took = await h
      .http()
      .post(csApi(`/cases/${globalCase.id}/assign`))
      .set(agent2.auth)
      .send({ userId: agent2.id })
      .expect(200);
    expect(took.body.assignedTo).toBe(agent2.id);
    const given = await h
      .http()
      .post(csApi(`/cases/${globalCase.id}/assign`))
      .set(ecom.auth)
      .send({ userId: agent.id, note: 'Agent 1 knows this customer' })
      .expect(200);
    expect(given.body.assignedTo).toBe(agent.id);
    // assignees must be able to work cases
    const bad = await h
      .http()
      .post(csApi(`/cases/${globalCase.id}/assign`))
      .set(ecom.auth)
      .send({ userId: mumStaff.id })
      .expect(422);
    expect(bad.body.code).toBe('CS_ASSIGNEE_NOT_AGENT');
    expect(
      (await caseEvents(h, globalCase.id)).filter((e) => e.event_type === 'cs.case.assigned'),
    ).toHaveLength(2);
    const mail = await h.db.one(
      `SELECT 1 FROM msg.message m JOIN msg.template t ON t.id = m.template_id
       WHERE t.code = 'CS_CASE_ASSIGNED' AND m.related_id = $1 AND m.user_id = $2`,
      [globalCase.id, agent2.id],
    );
    expect(mail).toBeUndefined(); // self-assignment sends no mail
    // creating a case for someone else needs the supervise permission
    await h
      .http()
      .post(csApi('/cases'))
      .set(agent.auth)
      .send({ customerId: custId, caseType: 'other', source: 'phone', subject: 'x', assignedTo: agent2.id })
      .expect(403);
  });

  it('reports: resolution time and complaint reasons', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const rt = await h
      .http()
      .get(csApi(`/reports/resolution-time?from=${today}`))
      .set(ecom.auth)
      .expect(200);
    expect(
      rt.body.some((r: { caseType: string; resolved: number }) => r.caseType === 'delivery_complaint'),
    ).toBe(true);
    const rs = await h
      .http()
      .get(csApi(`/reports/complaint-reasons?from=${today}`))
      .set(ecom.auth)
      .expect(200);
    expect(rs.body.some((r: { categoryCode: string }) => r.categoryCode === 'DAMAGED')).toBe(true);
  });

  it('categories and SLA are maintained by the supervisor only', async () => {
    const code = `T${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
    await h
      .http()
      .post(csApi('/categories'))
      .set(agent.auth)
      .send({ code, name: 'Test', caseType: 'other' })
      .expect(403);
    await h
      .http()
      .post(csApi('/categories'))
      .set(ecom.auth)
      .send({ code, name: 'Test', caseType: 'other' })
      .expect(201);
    await h
      .http()
      .patch(csApi(`/categories/${code}`))
      .set(ecom.auth)
      .send({ active: false })
      .expect(200);
    await h
      .http()
      .post(csApi('/cases'))
      .set(agent.auth)
      .send({ customerId: custId, caseType: 'other', source: 'phone', subject: 'x', categoryCode: code })
      .expect(422);
    const sla = await h.http().get(csApi('/sla-policies')).set(agent.auth).expect(200);
    expect(sla.body.map((s: { priority: string }) => s.priority)).toEqual([
      'urgent',
      'high',
      'medium',
      'low',
    ]);
    await h
      .http()
      .patch(csApi('/sla-policies/low'))
      .set(agent.auth)
      .send({ resolutionHours: 100 })
      .expect(403);
  });
});
