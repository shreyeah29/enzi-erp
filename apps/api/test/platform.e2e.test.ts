import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RequestContext } from '../src/platform/context/request-context.js';
import { FilesService } from '../src/platform/doc/files.service.js';
import { AccessService } from '../src/platform/iam/access.service.js';
import { totp } from '../src/platform/iam/crypto.js';
import { NumberingService } from '../src/platform/numbering/numbering.service.js';
import { OrgService } from '../src/platform/org/org.service.js';
import { ApprovalService } from '../src/platform/wf/approval.service.js';
import { Harness, PASSWORD, uniq } from './support/harness.js';
import { cookieAuth, refreshCookie } from './support/session-cookie.js';

const h = new Harness();
beforeAll(() => h.start());
afterAll(() => h.stop());

const asUser = <T>(id: string, fn: () => Promise<T>) =>
  RequestContext.run(
    { requestId: uniq('t'), actor: { type: 'user', id, email: 'x', mfa: true }, cache: new Map() },
    fn,
  );

describe('authentication', () => {
  it('rejects a wrong password, audits it, and locks after 5 failures', async () => {
    const u = await h.user([{ role: 'MERCHANDISER' }]);
    for (let i = 0; i < 5; i++) {
      const r = await h
        .http()
        .post('/api/v1/auth/login')
        .send({ email: u.email, password: 'wrong-password-x' });
      expect(r.status).toBe(401);
    }
    const locked = await h.http().post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD });
    expect(locked.body.code).toBe('ACCOUNT_LOCKED');
    const audits = await h.db.query(
      `SELECT count(*)::int AS n FROM audit.audit_log WHERE subject_id = $1 AND action = 'login_failed'`,
      [u.id],
    );
    expect(audits[0]).toEqual({ n: 6 });
  });

  it('requires MFA enrolment for sensitive roles, then TOTP at login', async () => {
    const u = await h.user([{ role: 'IT_ADMIN' }], { mfa: true });
    const blocked = await h.http().get('/api/v1/admin/users').set(u.auth);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('MFA_ENROLMENT_REQUIRED');
    const enrol = await h.http().post('/api/v1/auth/mfa/enrol').set(u.auth).expect(200);
    const confirmed = await h
      .http()
      .post('/api/v1/auth/mfa/confirm')
      .set(u.auth)
      .send({ code: totp(enrol.body.secret) })
      .expect(200);
    await h
      .http()
      .get('/api/v1/admin/users')
      .set({ Authorization: `Bearer ${confirmed.body.accessToken}` })
      .expect(200);
    const noCode = await h.http().post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD });
    expect(noCode.body.code).toBe('MFA_REQUIRED');
    await h
      .http()
      .post('/api/v1/auth/login')
      .send({ email: u.email, password: PASSWORD, totp: totp(enrol.body.secret) })
      .expect(200);
  });

  it('rotates refresh tokens and rejects reuse', async () => {
    const u = await h.user([{ role: 'MERCHANDISER' }]);
    const login = await h
      .http()
      .post('/api/v1/auth/login')
      .send({ email: u.email, password: PASSWORD })
      .expect(200);
    const first = refreshCookie(login)!;
    const r1 = await h.http().post('/api/v1/auth/refresh').set(cookieAuth(first)).expect(200);
    const second = refreshCookie(r1)!;
    expect(second).not.toBe(first);
    const reuse = await h.http().post('/api/v1/auth/refresh').set(cookieAuth(first));
    expect(reuse.body.code).toBe('TOKEN_REUSED');
    const after = await h.http().post('/api/v1/auth/refresh').set(cookieAuth(second));
    expect(after.status).toBe(401); // whole chain revoked
  });

  it('returns the caller profile with roles and permissions', async () => {
    const u = await h.user([{ role: 'MERCHANDISER' }]);
    const me = await h.http().get('/api/v1/auth/me').set(u.auth).expect(200);
    expect(me.body.roles[0].role).toBe('MERCHANDISER');
    expect(me.body.permissions).toContain('org.location.view');
  });
});

describe('AC-01 organisation set-up', () => {
  it('configures three legal entities with currency, periods and number series; SG holds no stock', async () => {
    const admin = await h.user([{ role: 'IT_ADMIN' }, { role: 'FINANCE_CONTROLLER' }]);
    const s = uniq().slice(-5);
    const mk = (code: string, cur: string, country: string, holdsStock: boolean) =>
      h
        .http()
        .post('/api/v1/admin/legal-entities')
        .set(admin.auth)
        .send({
          code: `${code}${s}`,
          name: `ENZI ${code}`,
          countryCode: country,
          functionalCurrency: cur,
          timezone: country === 'SG' ? 'Asia/Singapore' : 'Asia/Kolkata',
          holdsStock,
        })
        .expect(201);
    const sg = (await mk('SG', 'SGD', 'SG', false)).body;
    const ind = (await mk('IN', 'INR', 'IN', true)).body;
    const third = (await mk('T3', 'INR', 'IN', true)).body;
    expect(sg.holdsStock).toBe(false);
    expect(ind.functionalCurrency).toBe('INR');
    for (const le of [sg, ind, third]) {
      const start = le.countryCode === 'SG' ? '2027-01-01' : '2027-04-01';
      const fy = le.countryCode === 'SG' ? '2027' : '2027-28';
      const periods = await h
        .http()
        .post('/api/v1/admin/fiscal-years')
        .set(admin.auth)
        .send({ legalEntityId: le.id, fiscalYear: fy, startDate: start })
        .expect(201);
      expect(periods.body).toHaveLength(13);
      await h
        .http()
        .post('/api/v1/admin/number-series')
        .set(admin.auth)
        .send({ docType: 'PO', legalEntityId: le.id, fiscalYear: fy, prefix: `PO${le.code.slice(0, 2)}-` })
        .expect(201);
    }
    const overlap = await h
      .http()
      .post('/api/v1/admin/fiscal-years')
      .set(admin.auth)
      .send({ legalEntityId: sg.id, fiscalYear: '2027B', startDate: '2027-06-01' });
    expect(overlap.status).toBe(400); // fiscal year format
  });

  it('validates GSTINs', async () => {
    const admin = await h.user([{ role: 'IT_ADMIN' }]);
    const f = await h.org();
    const bad = await h
      .http()
      .post('/api/v1/admin/tax-registrations')
      .set(admin.auth)
      .send({ legalEntityId: f.legalEntities.in, taxType: 'IN_GST', registrationNo: '27ABCDE1234F1Z' });
    expect(bad.body.code).toBe('GSTIN_INVALID');
  });
});

describe('AC-02 scoped access', () => {
  it('a Mumbai-scoped store manager cannot act on Delhi', async () => {
    const f = await h.org();
    const u = await h.user([{ role: 'STORE_MANAGER', scopeType: 'location', scopeId: f.locations.mum }]);
    const access = h.app.get(AccessService);
    await asUser(u.id, async () => {
      expect(
        await access.can('org.location.view', {
          locationId: f.locations.mum,
          legalEntityId: f.legalEntities.in,
        }),
      ).toBe(true);
      expect(
        await access.can('org.location.view', {
          locationId: f.locations.del,
          legalEntityId: f.legalEntities.in,
        }),
      ).toBe(false);
      await expect(access.assert('org.location.view', { locationId: f.locations.del })).rejects.toMatchObject(
        { status: 403 },
      );
    });
    const denied = await h.db.query(
      `SELECT count(*)::int AS n FROM audit.audit_log WHERE actor_id = $1 AND action = 'denied'`,
      [u.id],
    );
    expect(denied[0]).toEqual({ n: 1 });
  });

  it('a legal-entity scope covers every location of that entity only', async () => {
    const f = await h.org();
    const u = await h.user([
      { role: 'AP_ACCOUNTANT', scopeType: 'legal_entity', scopeId: f.legalEntities.sg },
    ]);
    await asUser(u.id, async () => {
      const access = h.app.get(AccessService);
      expect(await access.can('org.fx.manage', { legalEntityId: f.legalEntities.sg })).toBe(true);
      expect(await access.can('org.fx.manage', { legalEntityId: f.legalEntities.in })).toBe(false);
    });
  });
});

describe('AC-03 maker-checker approvals', () => {
  it('rejects a decision by the requester, audits it, and accepts the policy approver', async () => {
    const maker = await h.user([{ role: 'FOUNDER' }]);
    const checker = await h.user([{ role: 'FOUNDER' }]);
    const outsider = await h.user([{ role: 'MERCHANDISER' }]);
    const approvals = h.app.get(ApprovalService);
    const approved: string[] = [];
    const subjectType = `test.subject.${uniq()}`;
    approvals.registerHandler(subjectType, {
      onApproved: async (o) => void approved.push(o.subjectId),
      onRejected: async () => undefined,
    });
    const subjectId = '01900000-0000-7000-8000-00000000abcd';
    const req = await asUser(maker.id, () =>
      approvals.request({
        policyCode: 'PRICE_CHANGE',
        subjectType,
        subjectId,
        snapshot: { price: '999.00' },
      }),
    );
    const self = await h
      .http()
      .post(`/api/v1/admin/approvals/${req.id}/decision`)
      .set(maker.auth)
      .send({ decision: 'approve' });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('WF_MAKER_CHECKER');
    const audited = await h.db.query(
      `SELECT after FROM audit.audit_log WHERE subject_id = $1 AND action = 'denied'`,
      [req.id],
    );
    expect(audited[0]?.after).toMatchObject({ reason: 'maker_checker' });
    const wrongRole = await h
      .http()
      .post(`/api/v1/admin/approvals/${req.id}/decision`)
      .set(outsider.auth)
      .send({ decision: 'approve' });
    expect(wrongRole.body.code).toBe('WF_NOT_APPROVER');
    const inbox = await h.http().get('/api/v1/admin/approvals/inbox').set(checker.auth).expect(200);
    expect(inbox.body.map((r: { id: string }) => r.id)).toContain(req.id);
    const ok = await h
      .http()
      .post(`/api/v1/admin/approvals/${req.id}/decision`)
      .set(checker.auth)
      .send({ decision: 'approve' })
      .expect(200);
    expect(ok.body.status).toBe('approved');
    expect(approved).toEqual([subjectId]);
    const again = await h
      .http()
      .post(`/api/v1/admin/approvals/${req.id}/decision`)
      .set(checker.auth)
      .send({ decision: 'approve' });
    expect(again.body.code).toBe('APPROVAL_NOT_PENDING');
  });

  it('requires a comment to reject', async () => {
    const maker = await h.user([{ role: 'MERCHANDISER' }]);
    const founder = await h.user([{ role: 'FOUNDER' }]);
    const approvals = h.app.get(ApprovalService);
    const req = await asUser(maker.id, () =>
      approvals.request({
        policyCode: 'PRICE_CHANGE',
        subjectType: 'x.y',
        subjectId: '01900000-0000-7000-8000-00000000abce',
        snapshot: {},
      }),
    );
    const r = await h
      .http()
      .post(`/api/v1/admin/approvals/${req.id}/decision`)
      .set(founder.auth)
      .send({ decision: 'reject' });
    expect(r.body.code).toBe('COMMENT_REQUIRED');
    await h
      .http()
      .post(`/api/v1/admin/approvals/${req.id}/decision`)
      .set(founder.auth)
      .send({ decision: 'reject', comment: 'too high' })
      .expect(200);
  });
});

describe('AC-06 audit trail is append-only', () => {
  it('cannot be updated, deleted or truncated by the application role', async () => {
    const row = await h.db.one<{ id: string }>(
      `SELECT id FROM audit.audit_log ORDER BY occurred_at DESC LIMIT 1`,
    );
    await expect(
      h.db.query(`UPDATE audit.audit_log SET action = 'update' WHERE id = $1`, [row!.id]),
    ).rejects.toThrow(/append-only/);
    await expect(h.db.query(`DELETE FROM audit.audit_log WHERE id = $1`, [row!.id])).rejects.toThrow(
      /append-only/,
    );
    await expect(h.db.query(`TRUNCATE audit.audit_log`)).rejects.toThrow(/append-only/);
  });

  it('records creates and updates with before and after', async () => {
    const admin = await h.user([{ role: 'IT_ADMIN' }]);
    const f = await h.org();
    const created = await h
      .http()
      .post('/api/v1/admin/locations')
      .set(admin.auth)
      .send({ code: `OF-${uniq()}`, name: 'Office', type: 'office', legalEntityId: f.legalEntities.in })
      .expect(201);
    await h
      .http()
      .patch(`/api/v1/admin/locations/${created.body.id}`)
      .set(admin.auth)
      .set('If-Match', '1')
      .send({ name: 'HQ' })
      .expect(200);
    const stale = await h
      .http()
      .patch(`/api/v1/admin/locations/${created.body.id}`)
      .set(admin.auth)
      .set('If-Match', '1')
      .send({ name: 'HQ2' });
    expect(stale.body.code).toBe('STALE_ROW_VERSION');
    const log = await h.db.query<{
      action: string;
      before: { name: string } | null;
      after: { name: string };
    }>(`SELECT action, before, after FROM audit.audit_log WHERE subject_id = $1 ORDER BY occurred_at`, [
      created.body.id,
    ]);
    expect(log.map((l) => l.action)).toEqual(['create', 'update']);
    expect(log[1]?.before?.name).toBe('Office');
    expect(log[1]?.after.name).toBe('HQ');
  });
});

describe('numbering and periods', () => {
  it('gap-free series do not lose numbers on rollback', async () => {
    const f = await h.org();
    await h.series('TEST_GST', f.legalEntities.in, 'GT', { gapFree: true });
    const n = h.app.get(NumberingService);
    const first = await h.db.tx(() =>
      n.next('TEST_GST', { legalEntityId: f.legalEntities.in, date: '2026-06-01' }),
    );
    await expect(
      h.db.tx(async () => {
        await n.next('TEST_GST', { legalEntityId: f.legalEntities.in, date: '2026-06-01' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const second = await h.db.tx(() =>
      n.next('TEST_GST', { legalEntityId: f.legalEntities.in, date: '2026-06-01' }),
    );
    expect(first).toBe('GT26-00001');
    expect(second).toBe('GT26-00002');
  });

  it('refuses postings into closed periods', async () => {
    const f = await h.org();
    const n = h.app.get(NumberingService);
    await h.db.query(
      `UPDATE org.fiscal_period SET status = 'closed' WHERE legal_entity_id = $1 AND start_date = '2026-05-01'`,
      [f.legalEntities.in],
    );
    await expect(n.assertOpen(f.legalEntities.in, '2026-05-10')).rejects.toMatchObject({
      code: 'PERIOD_CLOSED',
    });
    await expect(n.assertOpen(f.legalEntities.in, '2026-06-10')).resolves.toBeUndefined();
  });
});

describe('FX and UOM', () => {
  it('finds the latest rate on or before a date, direct or inverse', async () => {
    const org = h.app.get(OrgService);
    const day = `20${String(30 + Math.floor(Math.random() * 60)).padStart(2, '0')}-0${1 + Math.floor(Math.random() * 9)}-15`;
    await h.db.query(
      `INSERT INTO org.fx_rate (id, from_currency, to_currency, rate_date, rate, rate_type, source) VALUES (gen_random_uuid(), 'USD', 'SGD', $1, 1.35, 'reference', $2)`,
      [day, uniq()],
    );
    expect((await org.fxRate('USD', 'SGD', day)).toFixed(4)).toBe('1.3500');
    expect((await org.fxRate('SGD', 'USD', day)).toFixed(4)).toBe('0.7407');
    await expect(org.fxRate('USD', 'BDT', '1999-01-01')).rejects.toMatchObject({ code: 'FX_RATE_MISSING' });
  });

  it('converts with global factors and their inverse', async () => {
    const org = h.app.get(OrgService);
    expect((await org.convertQty('10', 'YD', 'M')).toFixed(3)).toBe('9.144');
    expect((await org.convertQty('500', 'G', 'KG')).toFixed(3)).toBe('0.500');
    await expect(org.convertQty('1', 'PCS', 'KG')).rejects.toMatchObject({ code: 'UOM_CONVERSION_MISSING' });
  });
});

describe('files', () => {
  it('uploads via signed URL, confirms, attaches and downloads', async () => {
    const u = await h.user([{ role: 'QC_INSPECTOR' }]);
    const intent = await h
      .http()
      .post('/api/v1/admin/files')
      .set(u.auth)
      .send({
        originalName: 'defect 1.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 5,
        retentionClass: 'photo_2y',
      })
      .expect(201);
    const url = new URL(intent.body.uploadUrl);
    await h
      .http()
      .put(url.pathname + url.search)
      .set('content-type', 'application/octet-stream')
      .send(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('hi')]))
      .expect(204);
    const confirmed = await h
      .http()
      .post(`/api/v1/admin/files/${intent.body.file.id}/confirm`)
      .set(u.auth)
      .expect(200);
    expect(confirmed.body.sha256).toHaveLength(64);
    const subjectId = '01900000-0000-7000-8000-0000000000aa';
    await h
      .http()
      .post('/api/v1/admin/attachments')
      .set(u.auth)
      .send({
        fileId: intent.body.file.id,
        subjectType: 'qa.inspection',
        subjectId,
        purpose: 'inspection_photo',
      })
      .expect(201);
    const list = await h
      .http()
      .get(`/api/v1/admin/attachments?subjectType=qa.inspection&subjectId=${subjectId}`)
      .set(u.auth)
      .expect(200);
    expect(list.body.length).toBeGreaterThan(0);
    const dl = await h
      .http()
      .get(`/api/v1/admin/files/${intent.body.file.id}/download-url`)
      .set(u.auth)
      .expect(200);
    const d = new URL(dl.body.url);
    const blob = await h
      .http()
      .get(d.pathname + d.search)
      .buffer(true)
      .parse((res, cb) => {
        const c: Buffer[] = [];
        res.on('data', (x: Buffer) => c.push(x));
        res.on('end', () => cb(null, Buffer.concat(c)));
      })
      .expect(200);
    expect((blob.body as Buffer).subarray(3).toString()).toBe('hi');
    expect(intent.body.file.deleteAfter).toBeTruthy();
  });

  it('AC-47 photos past their 2-year retention are purged unless on legal hold', async () => {
    const u = await h.user([{ role: 'QC_INSPECTOR' }]);
    const upload = async (): Promise<{ id: string; deleteAfter: string }> => {
      const intent = await h
        .http()
        .post('/api/v1/admin/files')
        .set(u.auth)
        .send({ originalName: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 3, retentionClass: 'photo_2y' })
        .expect(201);
      const url = new URL(intent.body.uploadUrl);
      await h
        .http()
        .put(url.pathname + url.search)
        .set('content-type', 'application/octet-stream')
        .send(Buffer.from([0xff, 0xd8, 0xff]))
        .expect(204);
      await h.http().post(`/api/v1/admin/files/${intent.body.file.id}/confirm`).set(u.auth).expect(200);
      return intent.body.file;
    };
    const fresh = await upload();
    const old = await upload();
    const held = await upload();
    // Retention is two years from upload.
    const years = (new Date(fresh.deleteAfter).getTime() - Date.now()) / (365.25 * 86_400_000);
    expect(years).toBeGreaterThan(1.9);
    expect(years).toBeLessThan(2.1);
    // Simulate two years passing for `old` and `held`; put `held` on legal hold.
    await h.db.query(
      `UPDATE doc.file_object SET delete_after = (now() - interval '3 days')::date WHERE id = ANY($1)`,
      [[old.id, held.id]],
    );
    await h.db.query(`UPDATE doc.file_object SET legal_hold = true WHERE id = $1`, [held.id]);
    // The purge takes 500 per run; drain any backlog the shared test database has accumulated.
    for (let i = 0; i < 50 && (await h.app.get(FilesService).purgeExpired()) > 0; i++);
    const rows = await h.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM doc.file_object WHERE id = ANY($1)`,
      [[fresh.id, old.id, held.id]],
    );
    const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect(status[old.id]).toBe('purged');
    expect(status[held.id]).toBe('stored');
    expect(status[fresh.id]).toBe('stored');
    const audit = await h.db.query(
      `SELECT 1 FROM audit.audit_log WHERE subject_type = 'doc.file_object' AND subject_id = $1 AND action = 'delete'`,
      [old.id],
    );
    expect(audit.length).toBe(1);
  });
});

describe('idempotency', () => {
  it('replays the stored response for a repeated key and rejects a changed body', async () => {
    const admin = await h.user([{ role: 'IT_ADMIN' }]);
    const key = `k-${uniq()}`;
    const body = { domain: 'adjustment', code: `R${uniq().slice(-6)}`, description: 'x' };
    const a = await h
      .http()
      .post('/api/v1/admin/reason-codes')
      .set(admin.auth)
      .set('Idempotency-Key', key)
      .send(body)
      .expect(201);
    const b = await h
      .http()
      .post('/api/v1/admin/reason-codes')
      .set(admin.auth)
      .set('Idempotency-Key', key)
      .send(body)
      .expect(201);
    expect(b.body.id).toBe(a.body.id);
    const c = await h
      .http()
      .post('/api/v1/admin/reason-codes')
      .set(admin.auth)
      .set('Idempotency-Key', key)
      .send({ ...body, description: 'y' });
    expect(c.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});
