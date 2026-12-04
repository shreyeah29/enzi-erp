import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExceptionService } from '../src/modules/ctl/index.js';
import { Harness, type Fixture } from './support/harness.js';

const h = new Harness();
let fx: Fixture;
let sm: Awaited<ReturnType<Harness['user']>>;
let otherSm: Awaited<ReturnType<Harness['user']>>;
let clerk: Awaited<ReturnType<Harness['user']>>;
let fc: Awaited<ReturnType<Harness['user']>>;

beforeAll(async () => {
  await h.start();
  fx = await h.org();
  sm = await h.user([{ role: 'STORE_MANAGER', scopeType: 'location', scopeId: fx.locations.mum }]);
  otherSm = await h.user([{ role: 'STORE_MANAGER', scopeType: 'location', scopeId: fx.locations.del }]);
  clerk = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: fx.locations.mum }]);
  fc = await h.user([
    { role: 'FINANCE_CONTROLLER', scopeType: 'legal_entity', scopeId: fx.legalEntities.in },
  ]);
});
afterAll(() => h.stop());

describe('CTL exception register', () => {
  it('raises idempotently per open source, owned by the scoped role holder, and enforces the lifecycle', async () => {
    const ex = h.app.get(ExceptionService);
    const sourceId = randomUUID();
    const raised = await ex.raise({
      exceptionType: 'session_cash_difference',
      sourceType: 'pos.session',
      sourceId,
      title: 'Cash short by 500',
      locationId: fx.locations.mum,
    });
    expect(raised.ownerUserId).toBe(sm.id);
    expect(raised.legalEntityId).toBe(fx.legalEntities.in);
    expect(raised.exceptionNo).toMatch(/^EXC-\d{6}$/);
    const again = await ex.raise({
      exceptionType: 'session_cash_difference',
      sourceType: 'pos.session',
      sourceId,
      title: 'dup',
      locationId: fx.locations.mum,
    });
    expect(again.id).toBe(raised.id);
    expect(again.duplicate).toBe(true);

    const id = raised.id as string;
    // visibility: owner sees it, the Delhi manager and a Mumbai clerk do not (clerk has view but not view_all)
    await h.http().get(`/api/v1/admin/ctl/exceptions/${id}`).set(sm.auth).expect(200);
    await h.http().get(`/api/v1/admin/ctl/exceptions/${id}`).set(otherSm.auth).expect(404);
    await h.http().get(`/api/v1/admin/ctl/exceptions/${id}`).set(clerk.auth).expect(404);
    const list = await h.http().get('/api/v1/admin/ctl/exceptions?status=active').set(fc.auth).expect(200);
    expect(list.body.some((e: { id: string }) => e.id === id)).toBe(true);

    await h.http().post(`/api/v1/admin/ctl/exceptions/${id}/acknowledge`).set(sm.auth).expect(200);
    // resolution needs a reason and a note
    await h
      .http()
      .post(`/api/v1/admin/ctl/exceptions/${id}/resolve`)
      .set(sm.auth)
      .send({ reasonCode: 'NOPE', note: 'x' })
      .expect(422);
    await h
      .http()
      .post(`/api/v1/admin/ctl/exceptions/${id}/resolve`)
      .set(sm.auth)
      .send({ reasonCode: 'ACCEPTED' })
      .expect(400);
    const res = await h
      .http()
      .post(`/api/v1/admin/ctl/exceptions/${id}/resolve`)
      .set(sm.auth)
      .send({ reasonCode: 'ACCEPTED', note: 'Counted twice, short confirmed' })
      .expect(200);
    expect(res.body.status).toBe('resolved');
    // a new raise for the same source after resolution creates a new record
    const fresh = await ex.raise({
      exceptionType: 'session_cash_difference',
      sourceType: 'pos.session',
      sourceId,
      title: 'Again',
      locationId: fx.locations.mum,
    });
    expect(fresh.id).not.toBe(id);
    await h.http().post(`/api/v1/admin/ctl/exceptions/${id}/close`).set(sm.auth).expect(200);
    const detail = await h.http().get(`/api/v1/admin/ctl/exceptions/${id}`).set(sm.auth).expect(200);
    expect(detail.body.events.map((e: { event: string }) => e.event)).toEqual([
      'created',
      'acknowledged',
      'resolved',
      'closed',
    ]);
  });

  it('reassignment is audited and overdue exceptions escalate without closing', async () => {
    const ex = h.app.get(ExceptionService);
    const r = await ex.raise({
      exceptionType: 'session_cash_difference',
      sourceType: 'pos.session',
      sourceId: randomUUID(),
      title: 'Over by 200',
      locationId: fx.locations.mum,
    });
    const id = r.id as string;
    // clerk cannot reassign
    await h
      .http()
      .post(`/api/v1/admin/ctl/exceptions/${id}/reassign`)
      .set(clerk.auth)
      .send({ ownerUserId: clerk.id, note: 'x' })
      .expect(403);
    await h
      .http()
      .post(`/api/v1/admin/ctl/exceptions/${id}/reassign`)
      .set(sm.auth)
      .send({ deadlineAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), note: 'backdate for test' })
      .expect(200);
    const audit = await h.db.query(
      `SELECT 1 FROM audit.audit_log WHERE subject_type = 'ctl.exception' AND subject_id = $1 AND action = 'update'`,
      [id],
    );
    expect(audit.length).toBe(1);
    const n = await ex.escalateOverdue();
    expect(n).toBeGreaterThanOrEqual(1);
    const row = await h.db.one<{ status: string; escalated_at: Date | null }>(
      `SELECT status, escalated_at FROM ctl.exception WHERE id = $1`,
      [id],
    );
    expect(row!.status).toBe('open');
    expect(row!.escalated_at).not.toBeNull();
    const msg = await h.db.one<{ recipient: string }>(
      `SELECT recipient FROM msg.message WHERE related_id = $1 AND recipient = $2`,
      [id, fc.email],
    );
    expect(msg).toBeTruthy();
    // escalation happens once
    const before = await h.db.query(
      `SELECT 1 FROM ctl.exception_event WHERE exception_id = $1 AND event = 'escalated'`,
      [id],
    );
    await ex.escalateOverdue();
    const after = await h.db.query(
      `SELECT 1 FROM ctl.exception_event WHERE exception_id = $1 AND event = 'escalated'`,
      [id],
    );
    expect(after.length).toBe(before.length);
  });
});
