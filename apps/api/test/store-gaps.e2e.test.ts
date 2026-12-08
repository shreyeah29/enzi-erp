import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD } from './support/harness.js';
import { Harness } from './support/harness.js';
import { onHand, seedStock } from './support/inv.js';
import {
  cart,
  idem,
  now,
  openSession,
  type PosWorld,
  post,
  posWorld,
  register,
  sellableStyle,
} from './support/pos.js';
import { cookieAuth, refreshCookie } from './support/session-cookie.js';

/**
 * ENZI Store gaps: staff PIN login on registered devices (§7.7, §13.2), held carts, the Store Manager's void decision
 * on the till, and the store routes for incoming transfer receipt (AC-31) and adjustment requests (AC-24).
 */
const h = new Harness();
let w: PosWorld;
let skus: { id: string; skuCode: string; barcode: string }[];
let sessionId: string;
const PIN = '482915';
const MGR_PIN = '730146';

const api = () => h.http();
const pinLogin = (body: Record<string, unknown>, device?: string) => {
  const r = api().post('/api/v1/auth/pin-login');
  if (device) r.set('X-Device-Token', device);
  return r.send(body);
};
const setPinAsAdmin = (userId: string, pin: string) =>
  api().post(`/api/v1/admin/users/${userId}/pin`).set(w.it.auth).send({ pin });

beforeAll(async () => {
  await h.start();
  w = await posWorld(h);
  skus = (await sellableStyle(h, w)).skus;
  sessionId = await openSession(h, w);
  await setPinAsAdmin(w.manager.id, MGR_PIN).expect(200);
}, 120_000);
afterAll(() => h.stop());

describe('staff PIN credential', () => {
  it('the user sets their own PIN with the current password; simple PINs are refused', async () => {
    await api()
      .post('/api/v1/auth/pin')
      .set(w.staff.auth)
      .send({ currentPassword: 'wrong-password', pin: PIN })
      .expect(403);
    const simple = await api()
      .post('/api/v1/auth/pin')
      .set(w.staff.auth)
      .send({ currentPassword: PASSWORD, pin: '111111' })
      .expect(400);
    expect(simple.body.code).toBe('PIN_TOO_SIMPLE');
    await api()
      .post('/api/v1/auth/pin')
      .set(w.staff.auth)
      .send({ currentPassword: PASSWORD, pin: PIN })
      .expect(204);
    const me = await api().get('/api/v1/auth/me').set(w.staff.auth).expect(200);
    expect(me.body).toMatchObject({ pinSet: true, pinLocked: false, deviceId: null });
    const row = await h.db.one<{ pin_hash: string }>(`SELECT pin_hash FROM iam."user" WHERE id = $1`, [
      w.staff.id,
    ]);
    expect(row!.pin_hash).toMatch(/^\$argon2id\$/);
  });

  it('only an IT admin resets another user’s PIN', async () => {
    await setPinAsAdmin(w.staff.id, PIN).expect(200);
    await api()
      .post(`/api/v1/admin/users/${w.staff.id}/pin`)
      .set(w.manager.auth)
      .send({ pin: '615243' })
      .expect(403);
  });
});

describe('PIN login on registered devices', () => {
  it('refuses a request without a device token, an unregistered device and a revoked device', async () => {
    const none = await pinLogin({ userId: w.staff.id, pin: PIN }).expect(401);
    expect(none.body.code).toBe('DEVICE_REQUIRED');
    const unknown = await pinLogin({ userId: w.staff.id, pin: PIN }, 'dev_not-a-real-device-token').expect(
      401,
    );
    expect(unknown.body.code).toBe('DEVICE_NOT_REGISTERED');
    const other = await register(h, w, w.org.locations.mum);
    await api().post(`/api/v1/admin/devices/${other.deviceId}/revoke`).set(w.it.auth).expect(200);
    const revoked = await pinLogin({ userId: w.staff.id, pin: PIN }, other.deviceToken).expect(401);
    expect(revoked.body.code).toBe('DEVICE_REVOKED');
  });

  it('refuses a device in a store the user has no role at', async () => {
    const delhi = await register(h, w, w.org.locations.del);
    const r = await pinLogin({ userId: w.staff.id, pin: PIN }, delhi.deviceToken).expect(403);
    expect(r.body.code).toBe('PIN_STORE_NOT_ALLOWED');
    // The staff picker of the Delhi till does not list the Mumbai staff member.
    const staff = await api()
      .get('/api/v1/auth/pin-login/staff')
      .set('X-Device-Token', delhi.deviceToken)
      .expect(200);
    expect(staff.body.map((s: { userId: string }) => s.userId)).not.toContain(w.staff.id);
  });

  it('lists the store’s PIN users for the till’s staff picker', async () => {
    const r = await api().get('/api/v1/auth/pin-login/staff').set(w.device).expect(200);
    const ids = r.body.map((s: { userId: string }) => s.userId);
    expect(ids).toEqual(expect.arrayContaining([w.staff.id, w.manager.id]));
    await api().get('/api/v1/auth/pin-login/staff').expect(401);
  });

  it('signs in with the PIN; the session is bound to the device for requests and refresh', async () => {
    const r = await pinLogin({ userId: w.staff.id, pin: PIN }, w.deviceToken).expect(200);
    expect(r.body.mfaEnrolmentRequired).toBe(false);
    const bearer = { Authorization: `Bearer ${r.body.accessToken}` };
    const me = await api().get('/api/v1/auth/me').set(bearer).set(w.device).expect(200);
    expect(me.body.id).toBe(w.staff.id);
    expect(me.body.deviceId).toBeTruthy();
    // Without the device token, or from another device, the session is refused.
    const noDev = await api().get('/api/v1/auth/me').set(bearer).expect(401);
    expect(noDev.body.code).toBe('DEVICE_REQUIRED');
    const other = await register(h, w, w.org.locations.mum);
    const mismatch = await api()
      .get('/api/v1/auth/me')
      .set(bearer)
      .set('X-Device-Token', other.deviceToken)
      .expect(401);
    expect(mismatch.body.code).toBe('DEVICE_MISMATCH');
    // The till can work: the PIN session opens a cart.
    const c = await api()
      .post('/api/v1/store/pos/sales')
      .set(bearer)
      .set(w.device)
      .set(idem())
      .send({ sessionId })
      .expect(201);
    expect(c.body.createdBy).toBe(w.staff.id);
    // Refresh needs the same device.
    const rt = refreshCookie(r)!;
    await api().post('/api/v1/auth/refresh').set(cookieAuth(rt)).expect(401);
    const ref = await api().post('/api/v1/auth/refresh').set(cookieAuth(rt)).set(w.device).expect(200);
    const t = await h.db.one<{ device_id: string | null }>(
      `SELECT device_id FROM iam.refresh_token WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [w.staff.id],
    );
    expect(t!.device_id).toBe(me.body.deviceId);
    // A PIN session cannot change the PIN.
    await api()
      .post('/api/v1/auth/pin')
      .set({ Authorization: `Bearer ${ref.body.accessToken}` })
      .set(w.device)
      .send({ currentPassword: PASSWORD, pin: '594817' })
      .expect(403);
    // Email works as the identifier too.
    await pinLogin({ email: w.staff.email, pin: PIN }, w.deviceToken).expect(200);
  });

  it('revoking the device ends its PIN sessions', async () => {
    const dev = await register(h, w, w.org.locations.mum);
    const r = await pinLogin({ userId: w.staff.id, pin: PIN }, dev.deviceToken).expect(200);
    const bearer = { Authorization: `Bearer ${r.body.accessToken}` };
    await api().get('/api/v1/auth/me').set(bearer).set('X-Device-Token', dev.deviceToken).expect(200);
    await api().post(`/api/v1/admin/devices/${dev.deviceId}/revoke`).set(w.it.auth).expect(200);
    const after = await api()
      .get('/api/v1/auth/me')
      .set(bearer)
      .set('X-Device-Token', dev.deviceToken)
      .expect(401);
    expect(after.body.code).toBe('DEVICE_REVOKED');
    await api()
      .post('/api/v1/auth/refresh')
      .set('X-Device-Token', dev.deviceToken)
      .set(cookieAuth(refreshCookie(r)!))
      .expect(401);
  });

  it('locks the PIN after 5 wrong attempts until it is reset', async () => {
    const u = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: w.org.locations.mum }]);
    await setPinAsAdmin(u.id, '258036').expect(200);
    for (let i = 1; i <= 4; i++) {
      const r = await pinLogin({ userId: u.id, pin: '000001' }, w.deviceToken).expect(401);
      expect(r.body.code).toBe('PIN_INVALID');
    }
    const fifth = await pinLogin({ userId: u.id, pin: '000001' }, w.deviceToken).expect(401);
    expect(fifth.body.code).toBe('PIN_LOCKED');
    // The right PIN no longer works; the account itself is not locked (password sign-in still works).
    const locked = await pinLogin({ userId: u.id, pin: '258036' }, w.deviceToken).expect(401);
    expect(locked.body.code).toBe('PIN_LOCKED');
    await api().post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD }).expect(200);
    const audit = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit.audit_log WHERE subject_id = $1 AND action = 'login_failed'`,
      [u.id],
    );
    expect(audit!.n).toBeGreaterThanOrEqual(6);
    // A reset by IT clears the lock.
    await setPinAsAdmin(u.id, '369147').expect(200);
    await pinLogin({ userId: u.id, pin: '369147' }, w.deviceToken).expect(200);
  });
});

describe('held carts', () => {
  it('holds a cart, blocks changes while held, lists it and recalls it', async () => {
    const saleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[0]!.id, qty: 2 }).expect(200);
    const held = await post(h, w.staff, `/sales/${saleId}/hold`, { note: 'Trying on sizes' }).expect(200);
    expect(held.body.heldAt).toBeTruthy();
    const blocked = await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[1]!.id, qty: 1 });
    expect(blocked.body.code).toBe('POS_SALE_HELD');
    const done = await post(h, w.staff, `/sales/${saleId}/complete`, { clientTimestamp: now() }, w.device);
    expect(done.body.code).toBe('POS_SALE_HELD');
    // Another cart can be served meanwhile.
    await cart(h, w, sessionId);
    const list = await api()
      .get(`/api/v1/store/pos/sessions/${sessionId}/held-sales`)
      .set(w.staff.auth)
      .expect(200);
    const row = list.body.find((r: { id: string }) => r.id === saleId);
    expect(row).toMatchObject({ holdNote: 'Trying on sizes', itemCount: 2, lineCount: 1 });
    const back = await post(h, w.staff, `/sales/${saleId}/recall`, {}).expect(200);
    expect(back.body.heldAt).toBeNull();
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[1]!.id, qty: 1 }).expect(200);
    const again = await post(h, w.staff, `/sales/${saleId}/recall`, {});
    expect(again.body.code).toBe('POS_SALE_NOT_HELD');
  });

  it('refuses to hold a cart with a payment on it', async () => {
    const saleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[0]!.id, qty: 1 }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/payments`, { tenderType: 'cash', tendered: '500' }).expect(200);
    const r = await post(h, w.staff, `/sales/${saleId}/hold`, {});
    expect(r.body.code).toBe('POS_HOLD_HAS_PAYMENTS');
  });
});

describe('Store Manager void decision on the till', () => {
  const completedSale = async () => {
    const saleId = await cart(h, w, sessionId);
    await post(h, w.staff, `/sales/${saleId}/lines`, { skuId: skus[2]!.id, qty: 1 }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/payments`, { tenderType: 'cash', tendered: '1050' }).expect(200);
    await post(h, w.staff, `/sales/${saleId}/complete`, { clientTimestamp: now() }, w.device).expect(200);
    await post(h, w.staff, `/sales/${saleId}/void`, { reason: 'Customer changed mind' }).expect(200);
    return saleId;
  };

  it('approves the void with the manager PIN on the store device', async () => {
    const saleId = await completedSale();
    const before = (await onHand(h, skus[2]!.id, w.org.locations.mum)).available;
    const wrong = await post(
      h,
      w.staff,
      `/sales/${saleId}/void/decision`,
      { managerUserId: w.manager.id, pin: '111112', decision: 'approve' },
      w.device,
    );
    expect(wrong.body.code).toBe('PIN_INVALID');
    // The cashier cannot approve their own void with their own PIN (maker-checker).
    const self = await post(
      h,
      w.staff,
      `/sales/${saleId}/void/decision`,
      { managerUserId: w.staff.id, pin: PIN, decision: 'approve' },
      w.device,
    );
    expect(self.body.code).toBe('WF_MAKER_CHECKER');
    const ok = await post(
      h,
      w.staff,
      `/sales/${saleId}/void/decision`,
      { managerUserId: w.manager.id, pin: MGR_PIN, decision: 'approve' },
      w.device,
    ).expect(200);
    expect(ok.body).toMatchObject({ status: 'voided', approvalStatus: 'approved' });
    expect((await onHand(h, skus[2]!.id, w.org.locations.mum)).available).toBe(before + 1);
    const s = await h.db.one<{ voided_by: string }>(`SELECT voided_by FROM pos.sale WHERE id = $1`, [saleId]);
    expect(s!.voided_by).toBe(w.manager.id);
  });

  it('needs a store device of the sale’s store and a manager; rejection keeps the sale', async () => {
    const saleId = await completedSale();
    const noDevice = await post(h, w.staff, `/sales/${saleId}/void/decision`, {
      managerUserId: w.manager.id,
      pin: MGR_PIN,
      decision: 'approve',
    });
    expect(noDevice.body.code).toBe('DEVICE_REQUIRED');
    // Another staff member's PIN is not a manager approval.
    const u = await h.user([{ role: 'STORE_STAFF', scopeType: 'location', scopeId: w.org.locations.mum }]);
    await setPinAsAdmin(u.id, '847362').expect(200);
    const notMgr = await post(
      h,
      w.staff,
      `/sales/${saleId}/void/decision`,
      { managerUserId: u.id, pin: '847362', decision: 'approve' },
      w.device,
    );
    expect(notMgr.body.code).toBe('WF_NOT_APPROVER');
    const rej = await post(
      h,
      w.staff,
      `/sales/${saleId}/void/decision`,
      { managerUserId: w.manager.id, pin: MGR_PIN, decision: 'reject', comment: 'Sale stands' },
      w.device,
    ).expect(200);
    expect(rej.body).toMatchObject({ status: 'completed', approvalStatus: 'rejected' });
  });
});

describe('store transfer receipt and adjustment requests', () => {
  it('AC-31 store flow: incoming list, lines with barcodes, scan receipt with a difference', async () => {
    const { wh, mum } = w.org.locations;
    const whOp = await h.user([{ role: 'WAREHOUSE_OPERATOR', scopeType: 'location', scopeId: wh }]);
    const [a, b] = [skus[0]!, skus[1]!];
    await seedStock(h, a.id, wh, 10);
    await seedStock(h, b.id, wh, 10);
    const t = await api()
      .post('/api/v1/admin/inv/transfers')
      .set(w.merch.auth)
      .send({
        fromLocationId: wh,
        toLocationId: mum,
        transferType: 'replenishment',
        lines: [
          { skuId: a.id, qty: 3 },
          { skuId: b.id, qty: 2 },
        ],
      })
      .expect(201);
    const id = t.body.id as string;
    await api().post(`/api/v1/admin/inv/transfers/${id}/approve`).set(w.merch.auth).expect(200);
    await api().post(`/api/v1/admin/inv/transfers/${id}/pick`).set(whOp.auth).expect(200);
    await api().post(`/api/v1/admin/inv/transfers/${id}/dispatch`).set(whOp.auth).send({}).expect(200);

    const inc = await api()
      .get('/api/v1/store/transfers/incoming')
      .query({ locationId: mum })
      .set(w.staff.auth)
      .expect(200);
    expect(inc.body.map((x: { id: string }) => x.id)).toContain(id);
    // Staff of another store do not see it (INV scope filter).
    const delStaff = await h.user([
      { role: 'STORE_STAFF', scopeType: 'location', scopeId: w.org.locations.del },
    ]);
    const other = await api()
      .get('/api/v1/store/transfers/incoming')
      .query({ locationId: mum })
      .set(delStaff.auth)
      .expect(200);
    expect(other.body.map((x: { id: string }) => x.id)).not.toContain(id);
    await api().get(`/api/v1/store/transfers/${id}`).set(delStaff.auth).expect(403);
    const detail = await api().get(`/api/v1/store/transfers/${id}`).set(w.staff.auth).expect(200);
    expect(detail.body.lines[0]).toMatchObject({ skuCode: expect.any(String), barcode: expect.any(String) });

    await api()
      .post(`/api/v1/store/transfers/${id}/receive`)
      .set(w.staff.auth)
      .send({ scans: [] })
      .expect(400); // Idempotency-Key required on the store surface
    const rec = await api()
      .post(`/api/v1/store/transfers/${id}/receive`)
      .set(w.staff.auth)
      .set(idem())
      .send({ scans: [...Array.from({ length: 3 }, () => ({ barcode: a.barcode })), { barcode: b.barcode }] })
      .expect(200);
    expect(rec.body.status).toBe('received_with_variance');
    expect(rec.body.lines.find((l: { skuId: string }) => l.skuId === b.id)).toMatchObject({
      qtyVariance: -1,
      barcode: b.barcode,
    });
    // The Store Manager sees the stock difference in the store exceptions list (CTL, read as is).
    const ex = await api()
      .get('/api/v1/admin/ctl/exceptions')
      .query({ locationId: mum, status: 'active' })
      .set(w.manager.auth)
      .expect(200);
    expect(ex.body.some((e: { sourceId: string }) => e.sourceId === id)).toBe(true);
  });

  it('AC-24 store adjustment request by barcode goes to HO approval; staff cannot request', async () => {
    const { mum } = w.org.locations;
    const body = {
      locationId: mum,
      reasonCode: 'DAMAGED',
      note: 'Torn seam found on the floor',
      lines: [{ barcode: skus[0]!.barcode, qtyDelta: -1 }],
    };
    await api()
      .post('/api/v1/store/adjustment-requests')
      .set(w.staff.auth)
      .set(idem())
      .send(body)
      .expect(403);
    const r = await api()
      .post('/api/v1/store/adjustment-requests')
      .set(w.manager.auth)
      .set(idem())
      .send(body)
      .expect(201);
    expect(r.body).toMatchObject({ status: 'requested', approvalRequestId: expect.any(String) });
    expect(r.body.lines[0]).toMatchObject({
      skuId: skus[0]!.id,
      qtyDelta: '-1.000',
      barcode: skus[0]!.barcode,
    });
    const list = await api()
      .get('/api/v1/store/adjustment-requests')
      .query({ locationId: mum })
      .set(w.staff.auth)
      .expect(200);
    expect(list.body.map((a: { id: string }) => a.id)).toContain(r.body.id);
    // The manager (requester) cannot approve it: HO decides.
    await api()
      .post(`/api/v1/admin/approvals/${r.body.approvalRequestId}/decision`)
      .set(w.manager.auth)
      .send({ decision: 'approve' })
      .expect(403);
  });
});
