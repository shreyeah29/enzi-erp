import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { phone } from './support/crm.js';
import { Harness, uniq } from './support/harness.js';
import { C, verifiedOtp } from './support/oms.js';

const h = new Harness();
beforeAll(() => h.start());
afterAll(() => h.stop());

describe('messaging templates', () => {
  it('creates a template with variables (jsonb column)', async () => {
    const admin = await h.user([{ role: 'IT_ADMIN' }]);
    const code = `FU_${uniq()}`;
    const r = await h
      .http()
      .post('/api/v1/admin/message-templates')
      .set(admin.auth)
      .send({
        code,
        channel: 'email',
        subject: 'Hello {{name}}',
        body: 'Hi {{name}}, order {{orderNo}}',
        variables: ['name', 'orderNo'],
        category: 'transactional',
      });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.variables).toEqual(['name', 'orderNo']);
    const row = await h.db.one<{ variables: unknown }>(`SELECT variables FROM msg.template WHERE code = $1`, [
      code,
    ]);
    expect(row!.variables).toEqual(['name', 'orderNo']);
  });
});

describe('Commerce /me/consents', () => {
  it('AC-42 the signed-in customer reads and changes their own consents (append-only in CRM)', async () => {
    await h.http().get(`${C}/me/consents`).expect(401);
    const ph = phone();
    const otp = await verifiedOtp(h, ph, 'customer_login');
    const login = await h
      .http()
      .post(`${C}/auth/otp/verify`)
      .send({
        phone: ph,
        ...otp,
        firstName: 'Meera',
        consents: [{ channel: 'whatsapp', purpose: 'marketing', granted: true }],
      });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const auth = { Authorization: `Bearer ${login.body.customerToken}` };

    const before = await h.http().get(`${C}/me/consents`).set(auth).expect(200);
    expect(before.body).toEqual([
      expect.objectContaining({ channel: 'whatsapp', purpose: 'marketing', granted: true }),
    ]);

    const bad = await h
      .http()
      .put(`${C}/me/consents`)
      .set(auth)
      .send({ consents: [{ channel: 'fax', purpose: 'marketing', granted: true }] });
    expect(bad.status).toBe(400);

    const put = await h
      .http()
      .put(`${C}/me/consents`)
      .set(auth)
      .send({
        consents: [
          { channel: 'whatsapp', purpose: 'marketing', granted: false },
          { channel: 'email', purpose: 'marketing', granted: true },
        ],
        consentTextVersion: 'v2',
      });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const after = await h.http().get(`${C}/me/consents`).set(auth).expect(200);
    const by = Object.fromEntries(
      (after.body as { channel: string; granted: boolean; source: string; consentTextVersion: string }[]).map(
        (c) => [c.channel, c],
      ),
    );
    expect(by.whatsapp).toMatchObject({ granted: false, source: 'web', consentTextVersion: 'v2' });
    expect(by.email).toMatchObject({ granted: true, source: 'web' });

    // History kept, and the change is published for MSG / CRM listeners.
    const me = await h.http().get(`${C}/me`).set(auth).expect(200);
    const customerId = me.body.customer.id as string;
    const hist = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM crm.consent WHERE customer_id = $1 AND channel = 'whatsapp'`,
      [customerId],
    );
    expect(hist!.n).toBe(2);
    const ev = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM intg.outbox_event WHERE event_type = 'crm.consent.changed' AND aggregate_id = $1`,
      [customerId],
    );
    expect(ev!.n).toBeGreaterThanOrEqual(2);
  });
});
