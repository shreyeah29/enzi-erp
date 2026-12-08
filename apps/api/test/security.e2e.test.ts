import { uuidv7 } from '@enzi/domain-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RequestContext } from '../src/platform/context/request-context.js';
import { VIRUS_SCAN, type VirusScanPort } from '../src/platform/doc/file-checks.js';
import { RateLimiter } from '../src/platform/http/rate-limit.js';
import { AuthService } from '../src/platform/iam/auth.service.js';
import { totp } from '../src/platform/iam/crypto.js';
import { ApprovalService } from '../src/platform/wf/approval.service.js';
import { Harness, PASSWORD, uniq } from './support/harness.js';
import { cookieAuth, refreshCookie } from './support/session-cookie.js';

/**
 * Remediation of docs/operations/SECURITY_REVIEW.md (H1-H3, M1, M4, M5, M7). Runs in the serial group, after the
 * module tests, so posted documents exist for the guard checks.
 */
const h = new Harness();
type User = Awaited<ReturnType<Harness['user']>>;

beforeAll(async () => {
  await h.start();
});
afterAll(async () => {
  await h.stop();
});

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);

async function upload(user: User, opts: { mime?: string; bytes?: Buffer; retentionClass?: string } = {}) {
  const bytes = opts.bytes ?? JPEG;
  const f = await h
    .http()
    .post('/api/v1/admin/files')
    .set(user.auth)
    .send({
      originalName: 'x.jpg',
      mimeType: opts.mime ?? 'image/jpeg',
      sizeBytes: bytes.length,
      retentionClass: opts.retentionClass ?? 'general',
    })
    .expect(201);
  const u = new URL(f.body.uploadUrl);
  await h
    .http()
    .put(u.pathname + u.search)
    .set('content-type', 'application/octet-stream')
    .send(bytes)
    .expect(204);
  return f.body.file.id as string;
}
const confirm = (user: User, id: string) => h.http().post(`/api/v1/admin/files/${id}/confirm`).set(user.auth);

describe('H1 attachment access control', () => {
  it('needs the subject view permission to list or download, and audits sensitive downloads', async () => {
    const hr = await h.user([{ role: 'HR_MANAGER' }]);
    const emp = await h.user([{ role: 'EMPLOYEE' }]);
    const employeeId = uuidv7();
    const fileId = await upload(hr, { retentionClass: 'hr_record' });
    await confirm(hr, fileId).expect(200);

    // Unattached: only the uploader can download it.
    await h.http().get(`/api/v1/admin/files/${fileId}/download-url`).set(hr.auth).expect(200);
    const other = await h.http().get(`/api/v1/admin/files/${fileId}/download-url`).set(emp.auth);
    expect(other.status).toBe(403);

    await h
      .http()
      .post('/api/v1/admin/attachments')
      .set(hr.auth)
      .send({ fileId, subjectType: 'hr.employee', subjectId: employeeId, purpose: 'other' })
      .expect(201);
    const q = `/api/v1/admin/attachments?subjectType=hr.employee&subjectId=${employeeId}`;
    expect((await h.http().get(q).set(hr.auth).expect(200)).body).toHaveLength(1);
    expect((await h.http().get(q).set(emp.auth)).status).toBe(403);
    expect((await h.http().get(`/api/v1/admin/files/${fileId}/download-url`).set(emp.auth)).status).toBe(403);

    await h.http().get(`/api/v1/admin/files/${fileId}/download-url`).set(hr.auth).expect(200);
    const audit = await h.db.query(
      `SELECT 1 FROM audit.audit_log WHERE action = 'view_sensitive' AND subject_id = $1 AND actor_id = $2`,
      [fileId, hr.id],
    );
    expect(audit.length).toBeGreaterThan(0);

    // Unknown subject types are refused rather than open to everyone.
    const unknown = await h
      .http()
      .get(`/api/v1/admin/attachments?subjectType=x.y&subjectId=${employeeId}`)
      .set(hr.auth);
    expect(unknown.body.code).toBe('ATTACHMENT_SUBJECT_UNSUPPORTED');
  });

  it('checks the scope of the subject (a store manager sees only their store)', async () => {
    const sale = await h.db.one<{ id: string; location_id: string }>(
      `SELECT id, location_id FROM pos.sale WHERE status = 'completed' LIMIT 1`,
    );
    expect(sale).toBeTruthy();
    const org = await h.org();
    const elsewhere = await h.user([
      { role: 'STORE_MANAGER', scopeType: 'location', scopeId: org.locations.mum },
    ]);
    const here = await h.user([{ role: 'STORE_MANAGER', scopeType: 'location', scopeId: sale!.location_id }]);
    const q = `/api/v1/admin/attachments?subjectType=pos.sale&subjectId=${sale!.id}`;
    expect((await h.http().get(q).set(elsewhere.auth)).status).toBe(403);
    await h.http().get(q).set(here.auth).expect(200);
  });
});

describe('H2 role assignment', () => {
  it('rejects self-assignment, sends sensitive roles to the Founder and revokes sessions', async () => {
    const admin = await h.user([{ role: 'IT_ADMIN' }]);
    const founder = await h.user([{ role: 'FOUNDER' }]);
    const target = await h.user([{ role: 'MERCHANDISER' }]);

    const self = await h
      .http()
      .post(`/api/v1/admin/users/${admin.id}/roles`)
      .set(admin.auth)
      .send({ roleCode: 'FOUNDER', scopeType: 'global' });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('IAM_SELF_ASSIGN');

    const login = await h
      .http()
      .post('/api/v1/auth/login')
      .send({ email: target.email, password: PASSWORD })
      .expect(200);

    // Non-sensitive role: assigned at once, and the target's refresh tokens are revoked.
    await h
      .http()
      .post(`/api/v1/admin/users/${target.id}/roles`)
      .set(admin.auth)
      .send({ roleCode: 'DESIGNER', scopeType: 'global' })
      .expect(201);
    const refresh = await h
      .http()
      .post('/api/v1/auth/refresh')
      .set(cookieAuth(refreshCookie(login)!));
    expect(refresh.status).toBe(401);

    // Sensitive role: pending until the Founder approves; the grantee can never approve it.
    const pending = await h
      .http()
      .post(`/api/v1/admin/users/${target.id}/roles`)
      .set(admin.auth)
      .send({ roleCode: 'FINANCE_CONTROLLER', scopeType: 'global' })
      .expect(201);
    expect(pending.body.status).toBe('pending_approval');
    const held = () =>
      h.db.query(
        `SELECT 1 FROM iam.role_assignment ra JOIN iam.role r ON r.id = ra.role_id WHERE ra.user_id = $1 AND r.code = 'FINANCE_CONTROLLER'`,
        [target.id],
      );
    expect(await held()).toHaveLength(0);
    const byAdmin = await h
      .http()
      .post(`/api/v1/admin/approvals/${pending.body.approvalRequestId}/decision`)
      .set(admin.auth)
      .send({ decision: 'approve' });
    expect(byAdmin.status).toBe(403);
    await h
      .http()
      .post(`/api/v1/admin/approvals/${pending.body.approvalRequestId}/decision`)
      .set(founder.auth)
      .send({ decision: 'approve' })
      .expect(200);
    expect(await held()).toHaveLength(1);
  });
});

describe('H3 rate limits and MFA lockout', () => {
  it('throttles login per e-mail when the limiter is on', async () => {
    const limiter = h.app.get(RateLimiter);
    limiter.enabled = true;
    try {
      const email = `${uniq('rl')}@test.enzi`.toLowerCase();
      const codes: number[] = [];
      for (let i = 0; i < 6; i++)
        codes.push(
          (await h.http().post('/api/v1/auth/login').send({ email, password: 'wrong-password-1' })).status,
        );
      expect(codes.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
      expect(codes[5]).toBe(429);
    } finally {
      limiter.enabled = false;
      limiter.reset();
    }
  });

  it('counts wrong TOTP codes toward the lockout', async () => {
    const u = await h.user([{ role: 'MERCHANDISER' }]);
    const { secret } = await h.app.get(AuthService).beginMfa(u.id, u.email);
    await h.db.query(`UPDATE iam."user" SET mfa_enrolled = true WHERE id = $1`, [u.id]);
    const good = totp(secret);
    const wrong = good === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await h
        .http()
        .post('/api/v1/auth/login')
        .send({ email: u.email, password: PASSWORD, totp: wrong });
      expect(r.body.code).toBe('MFA_INVALID');
    }
    const locked = await h
      .http()
      .post('/api/v1/auth/login')
      .send({ email: u.email, password: PASSWORD, totp: good });
    expect(locked.body.code).toBe('ACCOUNT_LOCKED');
  });
});

describe('M1 security headers', () => {
  it('sends HSTS and the helmet-style headers', async () => {
    const r = await h.http().get('/api/v1/health');
    expect(r.headers['strict-transport-security']).toContain('max-age=');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.headers['x-powered-by']).toBeUndefined();
  });
});

describe('M4 posted documents are immutable', () => {
  /** Run a statement in a transaction that is always rolled back; returns the error message, or null. */
  async function attempt(sql: string, params: unknown[] = []): Promise<string | null> {
    const c = await h.db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(sql, params);
      return null;
    } catch (e) {
      return (e as Error).message;
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }
  const one = async (sql: string) => {
    const r = await h.db.one<{ id: string }>(sql);
    expect(r, sql).toBeTruthy();
    return r!.id;
  };

  it('refuses forbidden updates and deletes, and allows the documented ones', async () => {
    const inv = await one(`SELECT id FROM fin.supplier_invoice WHERE status IN ('approved','paid') LIMIT 1`);
    expect(
      await attempt(
        `UPDATE fin.supplier_invoice SET supplier_invoice_no = supplier_invoice_no || 'X' WHERE id = $1`,
        [inv],
      ),
    ).toMatch(/immutable/);
    expect(await attempt(`DELETE FROM fin.supplier_invoice WHERE id = $1`, [inv])).toMatch(/immutable/);
    expect(await attempt(`UPDATE fin.supplier_invoice SET hold = hold WHERE id = $1`, [inv])).toBeNull();
    const lineInv = await one(
      `SELECT invoice_id AS id FROM fin.supplier_invoice_line l JOIN fin.supplier_invoice i ON i.id = l.invoice_id
       WHERE i.status <> 'draft' LIMIT 1`,
    );
    expect(await attempt(`DELETE FROM fin.supplier_invoice_line WHERE invoice_id = $1`, [lineInv])).toMatch(
      /immutable/,
    );

    const dn = await one(`SELECT id FROM fin.debit_note WHERE status = 'approved' LIMIT 1`);
    expect(
      await attempt(`UPDATE fin.debit_note SET debit_note_no = debit_note_no || 'X' WHERE id = $1`, [dn]),
    ).toMatch(/immutable/);

    const run = await one(`SELECT id FROM fin.payment_run WHERE status = 'confirmed' LIMIT 1`);
    expect(await attempt(`UPDATE fin.payment_run SET status = 'cancelled' WHERE id = $1`, [run])).toMatch(
      /immutable/,
    );
    const pay = await one(`SELECT id FROM fin.supplier_payment LIMIT 1`);
    expect(await attempt(`UPDATE fin.supplier_payment SET id = id WHERE id = $1`, [pay])).toMatch(
      /immutable/,
    );

    const ic = await one(`SELECT id FROM fin.intercompany_invoice WHERE status = 'posted' LIMIT 1`);
    expect(
      await attempt(
        `UPDATE fin.intercompany_invoice SET ic_invoice_no = ic_invoice_no || 'X' WHERE id = $1`,
        [ic],
      ),
    ).toMatch(/immutable/);
    expect(await attempt(`DELETE FROM fin.intercompany_invoice WHERE id = $1`, [ic])).toMatch(/immutable/);

    const sale = await one(
      `SELECT s.id FROM pos.sale s WHERE s.status = 'completed'
          AND EXISTS (SELECT 1 FROM pos.sale_payment p WHERE p.sale_id = s.id)
          AND EXISTS (SELECT 1 FROM pos.sale_line l WHERE l.sale_id = s.id) LIMIT 1`,
    );
    expect(await attempt(`UPDATE pos.sale SET invoice_no = 'FORGED' WHERE id = $1`, [sale])).toMatch(
      /immutable/,
    );
    expect(await attempt(`DELETE FROM pos.sale WHERE id = $1`, [sale])).toMatch(/immutable/);
    expect(
      await attempt(`UPDATE pos.sale SET reprint_count = reprint_count + 1 WHERE id = $1`, [sale]),
    ).toBeNull();
    expect(
      await attempt(`UPDATE pos.sale SET tax_document_id = tax_document_id WHERE id = $1`, [sale]),
    ).toBeNull();
    expect(await attempt(`UPDATE pos.sale_line SET qty = qty WHERE sale_id = $1`, [sale])).toMatch(
      /immutable/,
    );
    expect(
      await attempt(`UPDATE pos.sale_payment SET amount = amount + 1 WHERE sale_id = $1`, [sale]),
    ).toMatch(/immutable/);

    const pr = await one(`SELECT id FROM hr.payroll_result LIMIT 1`);
    expect(await attempt(`UPDATE hr.payroll_result SET id = id WHERE id = $1`, [pr])).toMatch(/immutable/);
    expect(await attempt(`DELETE FROM hr.payroll_result WHERE id = $1`, [pr])).toMatch(/immutable/);
  });
});

describe('M5 approval subject hash', () => {
  it('cancels the request with 409 when the subject changed after it was submitted', async () => {
    const approvals = h.app.get(ApprovalService);
    const state = new Map<string, { price: string }>();
    let executed = 0;
    approvals.registerHandler('test.m5_subject', {
      snapshotSubject: async (id) => state.get(id),
      onApproved: async () => void executed++,
      onRejected: async () => undefined,
    });
    const maker = await h.user([{ role: 'MERCHANDISER' }]);
    const founder = await h.user([{ role: 'FOUNDER' }]);
    const request = (subjectId: string) =>
      RequestContext.run(
        {
          requestId: uniq('t'),
          actor: { type: 'user', id: maker.id, email: maker.email, mfa: true },
          cache: new Map(),
        },
        () =>
          approvals.request({
            policyCode: 'PRICE_CHANGE',
            subjectType: 'test.m5_subject',
            subjectId,
            snapshot: {},
          }),
      );
    const decide = (id: string) =>
      h.http().post(`/api/v1/admin/approvals/${id}/decision`).set(founder.auth).send({ decision: 'approve' });

    const changed = uuidv7();
    state.set(changed, { price: '999' });
    const r1 = await request(changed);
    state.set(changed, { price: '1' }); // the maker edits the price after submitting
    const res = await decide(r1.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('APPROVAL_SUBJECT_CHANGED');
    expect(executed).toBe(0);
    const row = await h.db.one<{ status: string }>(`SELECT status FROM wf.approval_request WHERE id = $1`, [
      r1.id,
    ]);
    expect(row!.status).toBe('cancelled');

    const same = uuidv7();
    state.set(same, { price: '999' });
    const r2 = await request(same);
    await decide(r2.id).expect(200);
    expect(executed).toBe(1);
  });
});

describe('M7 upload checks', () => {
  it('refuses disallowed types, content that does not match, and quarantines infected files', async () => {
    const u = await h.user([{ role: 'QC_INSPECTOR' }]);
    const exe = await h
      .http()
      .post('/api/v1/admin/files')
      .set(u.auth)
      .send({ originalName: 'x.exe', mimeType: 'application/x-msdownload', sizeBytes: 3 });
    expect(exe.status).toBe(400);

    const fake = await upload(u, { bytes: Buffer.from('<script>') });
    expect((await confirm(u, fake)).body.code).toBe('FILE_TYPE_MISMATCH');

    const scanner = h.app.get<VirusScanPort>(VIRUS_SCAN);
    const original = scanner.scan.bind(scanner);
    scanner.scan = async () => 'infected';
    try {
      const bad = await upload(u);
      const r = await confirm(u, bad).expect(200);
      expect(r.body.status).toBe('quarantined');
      expect((await h.http().get(`/api/v1/admin/files/${bad}/download-url`).set(u.auth)).status).toBe(422);
    } finally {
      scanner.scan = original;
    }
  });
});
