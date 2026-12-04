import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, uniq, type Fixture } from './support/harness.js';
import { employee, fxRate, storedFile } from './support/hr.js';

const h = new Harness();
let fx: Fixture;
type U = Awaited<ReturnType<Harness['user']>>;
let founder: U, fc: U, hrm: U, mgr: U, staff: U, outsider: U;
let mgrEmp: string, staffEmp: string;

const decide = (u: U, requestId: string, decision: 'approve' | 'reject', comment?: string) =>
  h.http().post(`/api/v1/admin/approvals/${requestId}/decision`).set(u.auth).send({ decision, comment });

beforeAll(async () => {
  await h.start();
  fx = await h.org();
  founder = await h.user([{ role: 'FOUNDER' }]);
  fc = await h.user([{ role: 'FINANCE_CONTROLLER' }]);
  hrm = await h.user([{ role: 'HR_MANAGER' }]);
  mgr = await h.user([
    { role: 'STORE_MANAGER', scopeType: 'location', scopeId: fx.locations.mum },
    { role: 'LINE_MANAGER' },
  ]);
  staff = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: fx.locations.mum }]);
  outsider = await h.user([
    { role: 'STORE_MANAGER', scopeType: 'location', scopeId: fx.locations.del },
    { role: 'LINE_MANAGER' },
  ]);
  await employee(h, fx.legalEntities.in, founder.id);
  mgrEmp = await employee(h, fx.legalEntities.in, mgr.id);
  staffEmp = await employee(h, fx.legalEntities.in, staff.id, mgrEmp);
  await fxRate(h, 'USD', 'INR', '2026-01-01', '80');
});
afterAll(() => h.stop());

async function approvedTrip(u: U, allowance: string) {
  const t = await h
    .http()
    .post('/api/v1/field/me/trips')
    .set('Idempotency-Key', randomUUID())
    .set(u.auth)
    .send({
      purpose: 'Factory visit',
      destinationCountry: 'IN',
      destinationCity: 'Tiruppur',
      startDate: '2026-06-01',
      endDate: '2026-06-05',
      allowanceAmount: allowance,
    })
    .expect(201);
  expect(t.body.currency).toBe('INR');
  const s = await h
    .http()
    .post(`/api/v1/field/me/trips/${t.body.id}/submit`)
    .set('Idempotency-Key', randomUUID())
    .set(u.auth)
    .expect(200);
  return { id: t.body.id as string, requestId: s.body.approvalRequestId as string };
}

async function claimWith(u: U, tripId: string | null, lines: { amount: string; currency: string }[]) {
  const c = await h
    .http()
    .post('/api/v1/field/me/claims')
    .set('Idempotency-Key', randomUUID())
    .set(u.auth)
    .send({ tripId, claimDate: '2026-06-06' })
    .expect(201);
  for (const l of lines)
    await h
      .http()
      .post(`/api/v1/field/me/claims/${c.body.id}/lines`)
      .set('Idempotency-Key', randomUUID())
      .set(u.auth)
      .send({ category: 'hotel', spendDate: '2026-06-02', ...l, receiptFileId: await storedFile(h) })
      .expect(200);
  return c.body.id as string;
}

describe('HR employees and restricted compensation', () => {
  it('AC-45 salary is visible only to Founder and HR, including exports and the audit viewer', async () => {
    const e = await h
      .http()
      .post('/api/v1/admin/employees')
      .set(hrm.auth)
      .send({
        employeeNo: uniq('EMP'),
        legalEntityId: fx.legalEntities.in,
        fullName: 'Asha Rao',
        personalPhone: '+91 98765 43210',
        employmentType: 'full_time',
        countryCode: 'IN',
        managerEmployeeId: mgrEmp,
        startDate: '2026-04-01',
      })
      .expect(201);
    await h
      .http()
      .post(`/api/v1/admin/employees/${e.body.id}/compensation`)
      .set(hrm.auth)
      .send({ payBasis: 'monthly', amount: '55000', currency: 'INR', effectiveFrom: '2026-04-01' })
      .expect(201);
    await h
      .http()
      .put(`/api/v1/admin/employees/${e.body.id}/bank`)
      .set(hrm.auth)
      .send({ bankName: 'HDFC', accountNo: '50100012345678', ifscSwift: 'HDFC0001234' })
      .expect(200);

    // stored encrypted
    const raw = await h.db.query<{ amount_enc: Buffer }>(
      `SELECT amount_enc FROM hr.compensation WHERE employee_id = $1`,
      [e.body.id],
    );
    expect(raw[0]!.amount_enc.toString()).not.toContain('55000');

    // Founder and HR read it
    const hist = await h
      .http()
      .get(`/api/v1/admin/employees/${e.body.id}/compensation`)
      .set(founder.auth)
      .expect(200);
    expect(hist.body[0].amount).toBe('55000');
    const bank = await h.http().get(`/api/v1/admin/employees/${e.body.id}/bank`).set(hrm.auth).expect(200);
    expect(bank.body.accountNo).toBe('50100012345678');

    // IT admin sees employees but never salary
    const it = await h.user([{ role: 'IT_ADMIN' }]);
    await h.http().get(`/api/v1/admin/employees/${e.body.id}/compensation`).set(it.auth).expect(403);
    await h.http().get(`/api/v1/admin/employees/${e.body.id}/bank`).set(it.auth).expect(403);
    const list = await h
      .http()
      .get(`/api/v1/admin/employees?includeCompensation=true&search=${e.body.employeeNo}`)
      .set(it.auth)
      .expect(200);
    expect(list.body[0].currentCompensation).toBeUndefined();
    expect(list.body[0].personalPhone).not.toContain('98765');
    const full = await h
      .http()
      .get(`/api/v1/admin/employees?includeCompensation=true&search=${e.body.employeeNo}`)
      .set(hrm.auth)
      .expect(200);
    expect(full.body[0].currentCompensation.amount).toBe('55000');

    // exports: salary columns only for restricted holders
    const exp = await h
      .http()
      .get(`/api/v1/admin/employees/export?includeCompensation=true&search=${e.body.employeeNo}`)
      .set(founder.auth)
      .expect(200);
    expect(exp.body.columns).toContain('salaryAmount');
    expect(exp.body.rows[0].salaryAmount).toBe('55000');
    const auditor = await h.user([{ role: 'IT_ADMIN' }]);
    await h.http().get(`/api/v1/admin/employees/export`).set(auditor.auth).expect(403); // no export permission

    // audit viewer hides restricted subjects from non-holders; the amount never enters the audit trail
    const auditIt = await h
      .http()
      .get('/api/v1/admin/audit-log?subjectType=hr.compensation')
      .set(it.auth)
      .expect(200);
    expect(auditIt.body).toHaveLength(0);
    const auditF = await h
      .http()
      .get('/api/v1/admin/audit-log?subjectType=hr.compensation')
      .set(founder.auth)
      .expect(200);
    expect(auditF.body.length).toBeGreaterThan(0);
    expect(JSON.stringify(auditF.body)).not.toContain('55000');
  });

  it('rejects reporting cycles', async () => {
    const res = await h
      .http()
      .patch(`/api/v1/admin/employees/${mgrEmp}`)
      .set(hrm.auth)
      .send({ managerEmployeeId: staffEmp });
    expect(res.body.code).toBe('HR_MANAGER_CYCLE');
  });
});

describe('W11 trips, top-ups and expense claims', () => {
  it('the line manager approves a trip; another manager cannot', async () => {
    const t = await approvedTrip(staff, '10000');
    expect((await decide(outsider, t.requestId, 'approve')).body.code).toBe('WF_NOT_APPROVER');
    expect((await decide(staff, t.requestId, 'approve')).body.code).toBe('WF_MAKER_CHECKER');
    const inbox = await h.http().get('/api/v1/admin/approvals/inbox').set(mgr.auth).expect(200);
    expect(inbox.body.map((r: { id: string }) => r.id)).toContain(t.requestId);
    const outInbox = await h.http().get('/api/v1/admin/approvals/inbox').set(outsider.auth).expect(200);
    expect(outInbox.body.map((r: { id: string }) => r.id)).not.toContain(t.requestId);
    await decide(mgr, t.requestId, 'approve').expect(200);
    const got = await h.http().get(`/api/v1/field/me/trips/${t.id}`).set(staff.auth).expect(200);
    expect(got.body.status).toBe('approved');
    // others cannot see it
    await h.http().get(`/api/v1/field/me/trips/${t.id}`).set(outsider.auth).expect(404);
  });

  it('AC-16 top-ups are approved only by the Founder', async () => {
    const t = await approvedTrip(staff, '10000');
    await decide(mgr, t.requestId, 'approve').expect(200);
    const top = await h
      .http()
      .post(`/api/v1/field/me/trips/${t.id}/topups`)
      .set('Idempotency-Key', randomUUID())
      .set(staff.auth)
      .send({ amount: '2000', reason: 'Extended stay' })
      .expect(201);
    for (const u of [mgr, fc, hrm])
      expect((await decide(u, top.body.approvalRequestId, 'approve')).body.code).toBe('WF_NOT_APPROVER');
    await decide(founder, top.body.approvalRequestId, 'approve').expect(200);
    const got = await h.http().get(`/api/v1/field/me/trips/${t.id}`).set(staff.auth).expect(200);
    expect(got.body.cap).toBe('12000.0000');
  });

  it('AC-16 a trip claim above allowance + approved top-ups needs the Founder after the manager', async () => {
    const t = await approvedTrip(staff, '10000');
    await decide(mgr, t.requestId, 'approve').expect(200);

    // within the allowance: manager only
    const within = await claimWith(staff, t.id, [{ amount: '6000', currency: 'INR' }]);
    const s1 = await h
      .http()
      .post(`/api/v1/field/me/claims/${within}/submit`)
      .set('Idempotency-Key', randomUUID())
      .set(staff.auth)
      .expect(200);
    expect(s1.body.policyCode).toBe('EXPENSE_CLAIM');
    await decide(mgr, s1.body.approvalRequestId, 'approve').expect(200);
    const c1 = await h.http().get(`/api/v1/field/me/claims/${within}`).set(staff.auth).expect(200);
    expect(c1.body.status).toBe('manager_approved');
    const ev = await h.db.query(
      `SELECT payload FROM intg.outbox_event WHERE event_type = 'hr.expense_claim.approved' AND aggregate_id = $1`,
      [within],
    );
    expect(ev).toHaveLength(1);

    // 6000 + USD 60 (= 4800 INR at the claim-date rate) = 10800 > 10000
    const over = await claimWith(staff, t.id, [{ amount: '60', currency: 'USD' }]);
    const c2 = await h.http().get(`/api/v1/field/me/claims/${over}`).set(staff.auth).expect(200);
    expect(c2.body.totalBase).toBe('4800.0000');
    expect(c2.body.lines[0].fxRateClaimDate).toBe('80.00000000');
    const s2 = await h
      .http()
      .post(`/api/v1/field/me/claims/${over}/submit`)
      .set('Idempotency-Key', randomUUID())
      .set(staff.auth)
      .expect(200);
    expect(s2.body.policyCode).toBe('EXPENSE_CLAIM_OVER_ALLOWANCE');
    expect(s2.body.overAllowanceBase).toBe('800.0000');
    await decide(mgr, s2.body.approvalRequestId, 'approve').expect(200);
    // still blocked: the Founder step is pending
    const mid = await h.http().get(`/api/v1/field/me/claims/${over}`).set(staff.auth).expect(200);
    expect(mid.body.status).toBe('submitted');
    expect((await decide(fc, s2.body.approvalRequestId, 'approve')).body.code).toBe('WF_NOT_APPROVER');
    await decide(founder, s2.body.approvalRequestId, 'approve').expect(200);
    const done = await h.http().get(`/api/v1/field/me/claims/${over}`).set(staff.auth).expect(200);
    expect(done.body.status).toBe('manager_approved');
  });

  it('a manager cannot approve their own claim; the Founder claim goes to the Finance Controller', async () => {
    const own = await claimWith(mgr, null, [{ amount: '500', currency: 'INR' }]);
    const res = await h
      .http()
      .post(`/api/v1/field/me/claims/${own}/submit`)
      .set('Idempotency-Key', randomUUID())
      .set(mgr.auth);
    expect(res.body.code).toBe('HR_NO_LINE_MANAGER'); // the manager has no manager of their own

    const fClaim = await claimWith(founder, null, [{ amount: '900', currency: 'INR' }]);
    const s = await h
      .http()
      .post(`/api/v1/field/me/claims/${fClaim}/submit`)
      .set('Idempotency-Key', randomUUID())
      .set(founder.auth)
      .expect(200);
    expect(s.body.policyCode).toBe('EXPENSE_CLAIM_FOUNDER');
    expect((await decide(founder, s.body.approvalRequestId, 'approve')).body.code).toBe('WF_MAKER_CHECKER');
    expect((await decide(mgr, s.body.approvalRequestId, 'approve')).body.code).toBe('WF_NOT_APPROVER');
    await decide(fc, s.body.approvalRequestId, 'approve').expect(200);
  });

  it('OD-13 receipts are required above the configurable threshold', async () => {
    const c = await h
      .http()
      .post('/api/v1/field/me/claims')
      .set('Idempotency-Key', randomUUID())
      .set(staff.auth)
      .send({})
      .expect(201);
    const line = { category: 'meals', spendDate: '2026-06-02', amount: '250', currency: 'INR' };
    const noReceipt = await h
      .http()
      .post(`/api/v1/field/me/claims/${c.body.id}/lines`)
      .set('Idempotency-Key', randomUUID())
      .set(staff.auth)
      .send(line);
    expect(noReceipt.body.code).toBe('HR_RECEIPT_REQUIRED');
    await h
      .http()
      .put('/api/v1/admin/hr/settings')
      .set(staff.auth)
      .send({ receiptRequiredAbove: '300' })
      .expect(403);
    await h
      .http()
      .put('/api/v1/admin/hr/settings')
      .set(hrm.auth)
      .send({ receiptRequiredAbove: '300' })
      .expect(200);
    try {
      await h
        .http()
        .post(`/api/v1/field/me/claims/${c.body.id}/lines`)
        .set('Idempotency-Key', randomUUID())
        .set(staff.auth)
        .send(line)
        .expect(200);
    } finally {
      await h
        .http()
        .put('/api/v1/admin/hr/settings')
        .set(hrm.auth)
        .send({ receiptRequiredAbove: '0' })
        .expect(200);
    }
  });
});
