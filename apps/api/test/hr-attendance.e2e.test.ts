import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExceptionService } from '../src/modules/ctl/index.js';
import { deriveDay } from '../src/modules/hr/attendance.service.js';
import { FilesService } from '../src/platform/doc/files.service.js';
import { Harness, uniq, type Fixture } from './support/harness.js';
import { employee, placeAt, storedFile } from './support/hr.js';

const h = new Harness();
let fx: Fixture;
type U = Awaited<ReturnType<Harness['user']>>;
let founder: U, fc: U, hrm: U, mgr: U, staff: U, outsider: U;
let mgrEmp: string, staffEmp: string;

const post = (u: U, url: string, body: object = {}) =>
  h.http().post(url).set('Idempotency-Key', randomUUID()).set(u.auth).send(body);
const get = (u: U, url: string) => h.http().get(url).set(u.auth);
const decide = (u: U, requestId: string) =>
  h.http().post(`/api/v1/admin/approvals/${requestId}/decision`).set(u.auth).send({ decision: 'approve' });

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
  outsider = await h.user([{ role: 'STORE_MANAGER', scopeType: 'location', scopeId: fx.locations.del }]);
  await employee(h, fx.legalEntities.in, founder.id);
  mgrEmp = await employee(h, fx.legalEntities.in, mgr.id);
  staffEmp = await employee(h, fx.legalEntities.in, staff.id, mgrEmp);
  await placeAt(h, mgrEmp, fx.locations.mum);
  await placeAt(h, staffEmp, fx.locations.mum);
});
afterAll(() => h.stop());

describe('attendance derivation (unit)', () => {
  const at = (s: string) => new Date(`2026-03-10T${s}:00Z`);
  it('pairs punches, flags unmatched ones and derives overtime against the shift', () => {
    const base = { workDate: '2026-03-10', isHoliday: false, isWeeklyOff: false, plannedMinutes: 480 };
    expect(deriveDay({ ...base, punches: [] }).status).toBe('absent');
    expect(deriveDay({ ...base, isWeeklyOff: true, punches: [] }).status).toBe('weekly_off');
    expect(deriveDay({ ...base, isHoliday: true, punches: [] }).status).toBe('holiday');
    expect(deriveDay({ ...base, punches: [{ at: at('03:30'), direction: 'in' }] }).status).toBe('incomplete');
    const d = deriveDay({
      ...base,
      punches: [
        { at: at('03:30'), direction: 'in' },
        { at: at('08:00'), direction: 'out' },
        { at: at('08:30'), direction: 'in' },
        { at: at('14:30'), direction: 'out' },
      ],
    });
    expect(d).toMatchObject({ status: 'present', workedMinutes: 630, overtimeMinutes: 150 });
    const off = deriveDay({
      ...base,
      isWeeklyOff: true,
      punches: [
        { at: at('03:30'), direction: 'in' },
        { at: at('05:30'), direction: 'out' },
      ],
    });
    expect(off).toMatchObject({ status: 'present', workedMinutes: 120, overtimeMinutes: 120 });
    const noShift = deriveDay({
      ...base,
      plannedMinutes: null,
      punches: [
        { at: at('03:30'), direction: 'in' },
        { at: at('14:30'), direction: 'out' },
      ],
    });
    expect(noShift.overtimeMinutes).toBe(0);
  });
});

describe('HR attendance: punches and corrections', () => {
  it('Store PWA and Field punches are recorded for the caller only at their own locations', async () => {
    const s = await post(staff, '/api/v1/store/hr/punch', {
      direction: 'in',
      locationId: fx.locations.mum,
    }).expect(201);
    expect(s.body.punch).toMatchObject({ method: 'app', source: 'store', employeeId: staffEmp });
    expect(s.body.day.status).toBe('incomplete');
    const denied = await post(staff, '/api/v1/store/hr/punch', {
      direction: 'out',
      locationId: fx.locations.del,
    });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('HR_NOT_AT_LOCATION');

    const f = await post(mgr, '/api/v1/field/me/punch', {
      direction: 'in',
      geoLat: 19.07,
      geoLng: 72.87,
    }).expect(201);
    expect(f.body.punch).toMatchObject({ method: 'app', source: 'field', employeeId: mgrEmp });

    const today = (s.body.day.workDate as string).slice(0, 10);
    const mine = await get(staff, `/api/v1/field/me/attendance?from=${today}&to=${today}`).expect(200);
    expect(mine.body.punches).toHaveLength(1);
    const team = await get(mgr, `/api/v1/field/me/team/attendance?from=${today}&to=${today}`).expect(200);
    expect(team.body.some((d: { employeeId: string }) => d.employeeId === staffEmp)).toBe(true);
    // staff cannot read the Back Office register
    await get(staff, `/api/v1/admin/attendance?from=${today}&to=${today}`).expect(403);
  });

  it('AC-46 a punch correction keeps the original and corrected times', async () => {
    const p = await post(hrm, '/api/v1/admin/attendance/punches', {
      employeeId: staffEmp,
      punchedAt: '2026-03-10T03:30:00Z',
      direction: 'in',
      note: 'Biometric down',
    }).expect(201);
    const punchId = p.body.punch.id as string;
    expect(p.body.day).toMatchObject({ workDate: '2026-03-10', status: 'incomplete' });

    // only HR corrects
    const body = {
      employeeId: staffEmp,
      punchId,
      correctedTime: '2026-03-10T03:00:00Z',
      reason: 'Arrived 08:30',
    };
    await post(staff, '/api/v1/admin/punch-corrections', body).expect(403);
    await post(mgr, '/api/v1/admin/punch-corrections', body).expect(403);

    const c = await post(hrm, '/api/v1/admin/punch-corrections', body).expect(201);
    expect(c.body.punchId).toBe(punchId);
    expect(new Date(c.body.originalTime).toISOString()).toBe('2026-03-10T03:30:00.000Z');
    expect(new Date(c.body.correctedTime).toISOString()).toBe('2026-03-10T03:00:00.000Z');
    expect(c.body.correctedBy).toBe(hrm.id);

    // missing out punch: no original time
    const m = await post(hrm, '/api/v1/admin/punch-corrections', {
      employeeId: staffEmp,
      correctedTime: '2026-03-10T12:30:00Z',
      direction: 'out',
      reason: 'Forgot to punch out',
    }).expect(201);
    expect(m.body.punchId).toBeNull();
    expect(m.body.originalTime).toBeNull();
    expect(m.body.day).toMatchObject({ status: 'present', workedMinutes: 570 });

    // the original punch is never deleted: it stays, superseded, with its original time
    const orig = await h.db.one<{ punched_at: Date; is_superseded: boolean }>(
      `SELECT punched_at, is_superseded FROM hr.attendance_punch WHERE id = $1`,
      [punchId],
    );
    expect(orig!.punched_at.toISOString()).toBe('2026-03-10T03:30:00.000Z');
    expect(orig!.is_superseded).toBe(true);
    const list = await get(
      hrm,
      `/api/v1/admin/attendance/punches?employeeId=${staffEmp}&from=2026-03-10&to=2026-03-10`,
    ).expect(200);
    expect(list.body).toHaveLength(3);
    expect(list.body.find((r: { id: string }) => r.id === punchId)).toMatchObject({
      isSuperseded: true,
      correctionReason: 'Arrived 08:30',
    });
    const corr = await get(
      hrm,
      `/api/v1/admin/punch-corrections?employeeId=${staffEmp}&from=2026-03-01&to=2026-03-31`,
    ).expect(200);
    expect(corr.body).toHaveLength(2);

    // a superseded punch cannot be corrected again; correct the newer punch instead
    const again = await post(hrm, '/api/v1/admin/punch-corrections', body);
    expect(again.body.code).toBe('HR_PUNCH_SUPERSEDED');
    const audit = await h.db.query(
      `SELECT 1 FROM audit.audit_log WHERE subject_type = 'hr.punch_correction' AND subject_id = $1`,
      [c.body.id],
    );
    expect(audit).toHaveLength(1);
  });

  it('biometric import skips duplicates and reports unknown employees', async () => {
    const no = (await h.db.one<{ employee_no: string }>(`SELECT employee_no FROM hr.employee WHERE id = $1`, [
      mgrEmp,
    ]))!.employee_no;
    const punches = [
      { employeeNo: no, punchedAt: '2026-03-11T03:30:00Z', direction: 'in' },
      { employeeNo: no, punchedAt: '2026-03-11T12:30:00Z', direction: 'out' },
      { employeeNo: 'NOPE-1', punchedAt: '2026-03-11T03:30:00Z', direction: 'in' },
    ];
    const r = await post(hrm, '/api/v1/admin/attendance/punches/import', {
      deviceRef: 'BIO-MUM-1',
      locationId: fx.locations.mum,
      punches,
    }).expect(200);
    expect(r.body).toMatchObject({ imported: 2, duplicates: 0, unknownEmployeeNos: ['NOPE-1'] });
    const again = await post(hrm, '/api/v1/admin/attendance/punches/import', {
      deviceRef: 'BIO-MUM-1',
      punches,
    }).expect(200);
    expect(again.body).toMatchObject({ imported: 0, duplicates: 2 });
    const days = await get(
      hrm,
      `/api/v1/admin/attendance?employeeId=${mgrEmp}&from=2026-03-11&to=2026-03-11`,
    ).expect(200);
    expect(days.body[0]).toMatchObject({ status: 'present', workedMinutes: 540 });
  });

  it('shifts, weekly offs and holidays drive the monthly summary', async () => {
    const shift = await post(hrm, '/api/v1/admin/hr/shifts', {
      code: uniq('GEN'),
      name: 'General',
      startTime: '09:00',
      endTime: '18:00',
      breakMinutes: 60,
    }).expect(201);
    await post(hrm, `/api/v1/admin/employees/${staffEmp}/shift-assignments`, {
      shiftId: shift.body.id,
      effectiveFrom: '2026-04-01',
      weeklyOffDays: [0],
    }).expect(201);
    await post(staff, '/api/v1/admin/hr/holidays', {
      legalEntityId: fx.legalEntities.in,
      holidayDate: '2026-04-14',
      name: 'Ambedkar Jayanti',
    }).expect(403);
    await post(hrm, '/api/v1/admin/hr/holidays', {
      legalEntityId: fx.legalEntities.in,
      holidayDate: '2026-04-14',
      name: 'Ambedkar Jayanti',
    }).expect(201);
    // Monday 6 April: 09:00 to 20:00 IST = 660 minutes, 180 above the 480-minute shift
    for (const [t, d] of [
      ['2026-04-06T03:30:00Z', 'in'],
      ['2026-04-06T14:30:00Z', 'out'],
    ] as const)
      await post(hrm, '/api/v1/admin/attendance/punches', {
        employeeId: staffEmp,
        punchedAt: t,
        direction: d,
        note: 'register',
      }).expect(201);
    await get(
      staff,
      `/api/v1/admin/attendance/summary?legalEntityId=${fx.legalEntities.in}&month=2026-04`,
    ).expect(403);
    const s = await get(
      hrm,
      `/api/v1/admin/attendance/summary?legalEntityId=${fx.legalEntities.in}&month=2026-04`,
    ).expect(200);
    expect(s.body.daysInMonth).toBe(30);
    const me = s.body.employees.find((e: { employeeId: string }) => e.employeeId === staffEmp);
    // April 2026 Sundays: 5, 12, 19, 26
    expect(me).toMatchObject({
      present: 1,
      holiday: 1,
      weeklyOff: 4,
      absent: 24,
      incomplete: 0,
      workedMinutes: 660,
      overtimeMinutes: 180,
    });
    // the Founder views attendance too (§11.3)
    await get(
      founder,
      `/api/v1/admin/attendance/summary?legalEntityId=${fx.legalEntities.in}&month=2026-04`,
    ).expect(200);
  });
});

describe('HR payroll inputs (RESTRICTED)', () => {
  let periodId: string;
  let claimId: string;

  it('locks the month: attendance, approved claims and allowances become inputs; incomplete days block', async () => {
    await post(hrm, `/api/v1/admin/employees/${staffEmp}/compensation`, {
      payBasis: 'monthly',
      amount: '30000',
      currency: 'INR',
      effectiveFrom: '2026-01-01',
    }).expect(201);

    // an approved trip with an allowance in May
    const t = await post(staff, '/api/v1/field/me/trips', {
      purpose: 'Mill visit',
      destinationCountry: 'IN',
      destinationCity: 'Ludhiana',
      startDate: '2026-05-10',
      endDate: '2026-05-12',
      allowanceAmount: '5000',
    }).expect(201);
    const ts = await post(staff, `/api/v1/field/me/trips/${t.body.id}/submit`).expect(200);
    await decide(mgr, ts.body.approvalRequestId).expect(200);

    // a manager-approved claim
    const c = await post(staff, '/api/v1/field/me/claims', { claimDate: '2026-05-20' }).expect(201);
    claimId = c.body.id;
    await post(staff, `/api/v1/field/me/claims/${claimId}/lines`, {
      category: 'local_conveyance',
      spendDate: '2026-05-19',
      amount: '1200',
      currency: 'INR',
      receiptFileId: await storedFile(h),
    }).expect(200);
    const cs = await post(staff, `/api/v1/field/me/claims/${claimId}/submit`).expect(200);
    await decide(mgr, cs.body.approvalRequestId).expect(200);

    await post(founder, '/api/v1/admin/payroll-periods', {
      legalEntityId: fx.legalEntities.in,
      month: '2026-05',
    }).expect(403);
    const p = await post(hrm, '/api/v1/admin/payroll-periods', {
      legalEntityId: fx.legalEntities.in,
      month: '2026-05',
    }).expect(201);
    periodId = p.body.id;

    // a missing punch blocks the lock until HR corrects it
    await post(hrm, '/api/v1/admin/attendance/punches', {
      employeeId: staffEmp,
      punchedAt: '2026-05-04T03:30:00Z',
      direction: 'in',
      note: 'register',
    }).expect(201);
    const blocked = await post(hrm, `/api/v1/admin/payroll-periods/${periodId}/lock-inputs`);
    expect(blocked.body.code).toBe('HR_ATTENDANCE_INCOMPLETE');
    await post(hrm, '/api/v1/admin/punch-corrections', {
      employeeId: staffEmp,
      correctedTime: '2026-05-04T12:30:00Z',
      direction: 'out',
      reason: 'Missed punch out',
    }).expect(201);

    await post(staff, `/api/v1/admin/payroll-periods/${periodId}/lock-inputs`).expect(403);
    const locked = await post(hrm, `/api/v1/admin/payroll-periods/${periodId}/lock-inputs`).expect(200);
    expect(locked.body.status).toBe('inputs_locked');

    const claim = await get(staff, `/api/v1/field/me/claims/${claimId}`).expect(200);
    expect(claim.body.status).toBe('included_in_payroll');

    const detail = await get(hrm, `/api/v1/admin/payroll-periods/${periodId}`).expect(200);
    const mine = detail.body.inputs.filter((i: { employeeId: string }) => i.employeeId === staffEmp);
    const byType = (k: string) => mine.filter((i: { inputType: string }) => i.inputType === k);
    expect(byType('days_worked')[0].amountOrQty).toBe('1.0000');
    expect(byType('reimbursement')[0]).toMatchObject({ amountOrQty: '1200.0000', currency: 'INR' });
    expect(byType('allowance')[0]).toMatchObject({ amountOrQty: '5000.0000', sourceId: t.body.id });

    // attendance for a locked month cannot change
    const late = await post(hrm, '/api/v1/admin/attendance/punches', {
      employeeId: staffEmp,
      punchedAt: '2026-05-05T03:30:00Z',
      direction: 'in',
      note: 'late entry',
    });
    expect(late.body.code).toBe('HR_PAYROLL_LOCKED');
  });

  it('AC-45 the payroll export is visible only to Founder and HR, including the audit viewer', async () => {
    for (const u of [staff, mgr, fc, outsider]) {
      await post(u, `/api/v1/admin/payroll-periods/${periodId}/export`).expect(403);
      await get(u, `/api/v1/admin/payroll-periods/${periodId}`).expect(403);
    }
    const ex = await post(hrm, `/api/v1/admin/payroll-periods/${periodId}/export`).expect(200);
    expect(ex.body.status).toBe('exported');
    expect(ex.body.file.url).toContain('/files/blob');
    const f = await h.db.one<{ storage_key: string; retention_class: string; mime_type: string }>(
      `SELECT storage_key, retention_class, mime_type FROM doc.file_object WHERE id = $1`,
      [ex.body.file.id],
    );
    expect(f).toMatchObject({ retention_class: 'hr_record', mime_type: 'text/csv' });
    const csv = (await h.app.get(FilesService).storage.get(f!.storage_key)).toString('utf8');
    const [header, ...lines] = csv.trim().split('\r\n');
    expect(header).toContain('employee_no,full_name,employment_type,pay_basis,pay_amount');
    const no = (await h.db.one<{ employee_no: string }>(`SELECT employee_no FROM hr.employee WHERE id = $1`, [
      staffEmp,
    ]))!.employee_no;
    const row = lines.find((l) => l.includes(no))!.split(',');
    const col = (k: string) => row[header!.split(',').indexOf(k)];
    expect(col('pay_amount')).toBe('30000');
    expect(col('days_present')).toBe('1');
    expect(col('reimbursements')).toBe('1200.00');
    expect(col('allowances')).toBe('5000.00');

    // the Founder may view and export too
    await get(founder, `/api/v1/admin/payroll-periods/${periodId}`).expect(200);
    await post(founder, `/api/v1/admin/payroll-periods/${periodId}/export`).expect(200);
    await get(founder, `/api/v1/admin/payroll-periods/${periodId}/export`).expect(200);

    // the audit trail records the export, and hides it from audit viewers without hr.compensation.view
    const exports = await h.db.query(
      `SELECT 1 FROM audit.audit_log WHERE subject_type = 'hr.payroll_period' AND subject_id = $1 AND action = 'export'`,
      [periodId],
    );
    expect(exports.length).toBe(2);
    const fcView = await get(fc, `/api/v1/admin/audit-log?subjectId=${periodId}`).expect(200);
    expect(fcView.body).toHaveLength(0);
    const hrView = await get(hrm, `/api/v1/admin/audit-log?subjectId=${periodId}`).expect(200);
    expect(hrView.body.length).toBeGreaterThan(0);
  });

  it('imports results encrypted; FIN gets aggregate totals only; claims become paid', async () => {
    const no = (await h.db.one<{ employee_no: string }>(`SELECT employee_no FROM hr.employee WHERE id = $1`, [
      staffEmp,
    ]))!.employee_no;
    const body = {
      rows: [{ employeeNo: no, gross: '36200', net: '33000', employerCost: '39800', currency: 'INR' }],
    };
    await post(founder, `/api/v1/admin/payroll-periods/${periodId}/import-results`, body).expect(403);
    const bad = await post(hrm, `/api/v1/admin/payroll-periods/${periodId}/import-results`, {
      rows: [{ ...body.rows[0], employeeNo: 'NOT-HERE' }],
    });
    expect(bad.body.code).toBe('HR_PAYROLL_UNKNOWN_EMPLOYEE');
    const r = await post(hrm, `/api/v1/admin/payroll-periods/${periodId}/import-results`, body).expect(200);
    expect(r.body.status).toBe('results_imported');
    const raw = await h.db.one<{ gross_enc: Buffer }>(
      `SELECT gross_enc FROM hr.payroll_result WHERE period_id = $1`,
      [periodId],
    );
    expect(raw!.gross_enc.toString()).not.toContain('36200');
    const ev = await h.db.one<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM intg.outbox_event WHERE event_type = 'hr.payroll.results_imported' AND aggregate_id = $1`,
      [periodId],
    );
    expect(ev!.payload.totals).toEqual([
      { currency: 'INR', employees: 1, gross: '36200.0000', net: '33000.0000', employerCost: '39800.0000' },
    ]);
    expect(JSON.stringify(ev!.payload)).not.toContain(no);
    await get(fc, `/api/v1/admin/payroll-periods/${periodId}/results`).expect(403);
    const res = await get(hrm, `/api/v1/admin/payroll-periods/${periodId}/results`).expect(200);
    expect(res.body[0]).toMatchObject({ employeeNo: no, gross: '36200.0000', net: '33000.0000' });
    const claim = await get(staff, `/api/v1/field/me/claims/${claimId}`).expect(200);
    expect(claim.body.status).toBe('paid');
  });

  it('a locked period can be reopened before export, releasing its claims', async () => {
    const p = await post(hrm, '/api/v1/admin/payroll-periods', {
      legalEntityId: fx.legalEntities.in,
      month: '2026-06',
    }).expect(201);
    const c = await post(staff, '/api/v1/field/me/claims', { claimDate: '2026-06-10' }).expect(201);
    await post(staff, `/api/v1/field/me/claims/${c.body.id}/lines`, {
      category: 'meals',
      spendDate: '2026-06-09',
      amount: '300',
      currency: 'INR',
      receiptFileId: await storedFile(h),
    }).expect(200);
    const cs = await post(staff, `/api/v1/field/me/claims/${c.body.id}/submit`).expect(200);
    await decide(mgr, cs.body.approvalRequestId).expect(200);
    await post(hrm, `/api/v1/admin/payroll-periods/${p.body.id}/lock-inputs`).expect(200);
    expect((await get(staff, `/api/v1/field/me/claims/${c.body.id}`)).body.status).toBe(
      'included_in_payroll',
    );
    const r = await post(hrm, `/api/v1/admin/payroll-periods/${p.body.id}/reopen`).expect(200);
    expect(r.body.status).toBe('open');
    expect((await get(staff, `/api/v1/field/me/claims/${c.body.id}`)).body.status).toBe('manager_approved');
    const n = await h.db.query(`SELECT 1 FROM hr.payroll_input WHERE period_id = $1`, [p.body.id]);
    expect(n).toHaveLength(0);
  });
});

describe('CTL escalation reaches the owner line manager', () => {
  it('an overdue exception notifies the escalation role and the owner manager from HR', async () => {
    const ex = h.app.get(ExceptionService);
    const r = await ex.raise({
      exceptionType: 'session_cash_difference',
      sourceType: 'pos.session',
      sourceId: randomUUID(),
      title: 'Short by 150',
      locationId: fx.locations.mum,
      ownerUserId: staff.id,
    });
    await h.db.query(`UPDATE ctl.exception SET deadline_at = now() - interval '3 days' WHERE id = $1`, [
      r.id,
    ]);
    await ex.escalateOverdue();
    const msg = await h.db.one(`SELECT 1 FROM msg.message WHERE related_id = $1 AND recipient = $2`, [
      r.id,
      mgr.email,
    ]);
    expect(msg).toBeTruthy();
    const ev = await h.db.one<{ data: { managerUserId: string | null } }>(
      `SELECT data FROM ctl.exception_event WHERE exception_id = $1 AND event = 'escalated'`,
      [r.id],
    );
    expect(ev!.data.managerUserId).toBe(mgr.id);
    const out = await h.db.one<{ payload: { managerUserId: string } }>(
      `SELECT payload FROM intg.outbox_event WHERE event_type = 'ctl.exception.overdue' AND aggregate_id = $1`,
      [r.id],
    );
    expect(out!.payload.managerUserId).toBe(mgr.id);
  });
});
