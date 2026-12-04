import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PoService } from '../src/modules/src/index.js';
import { RequestContext } from '../src/platform/context/request-context.js';
import { OutboxService } from '../src/platform/outbox/outbox.service.js';
import { Harness } from './support/harness.js';
import { approveBulk, inDays, srcWorld, styleColour, type SrcWorld } from './support/src.js';

const h = new Harness();
let w: SrcWorld;
const API = '/api/v1/admin/src';

beforeAll(async () => {
  await h.start();
  w = await srcWorld(h);
});
afterAll(() => h.stop());

async function fgPo(styleColourId: string, qty = ['100', '200', '100'], price = '7.5') {
  const res = await h
    .http()
    .post(`${API}/purchase-orders`)
    .set(w.sm.auth)
    .send({
      poType: 'finished_goods',
      supplierId: w.supplierId,
      legalEntityId: w.fx.legalEntities.sg,
      shipToLocationId: w.fx.locations.wh,
      exFactoryDate: inDays(90),
      matrix: [
        {
          styleColourId,
          unitPrice: price,
          sizes: w.sizes.map((s, i) => ({ sizeId: s.id, qty: qty[i] })),
        },
      ],
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as {
    id: string;
    poNo: string;
    lines: { id: string; qtyOrdered: string; unitPrice: string }[];
  };
}

function decide(requestId: string, user = w.founder, decision: 'approve' | 'reject' = 'approve') {
  return h
    .http()
    .post(`/api/v1/admin/approvals/${requestId}/decision`)
    .set(user.auth)
    .send({ decision, comment: decision === 'reject' ? 'no' : undefined });
}

async function approvedPo(qty?: string[]) {
  const sc = await styleColour(h, w, true);
  const po = await fgPo(sc.styleColourId, qty);
  const sub = await h.http().post(`${API}/purchase-orders/${po.id}/submit`).set(w.sm.auth).expect(200);
  await decide(sub.body.approvalRequestId).expect(200);
  return { ...po, ...sc };
}

describe('suppliers, payment terms and bank details', () => {
  it('rejects payment terms that do not add up to 100%', async () => {
    const r = await h
      .http()
      .post(`${API}/payment-terms`)
      .set(w.sm.auth)
      .send({ code: 'BAD99', description: 'x', lines: [{ percent: '30', trigger: 'po_date' }] });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('SRC_TERM_PERCENT_NOT_100');
  });

  it('bank details are encrypted, masked and become active only after a second person verifies them', async () => {
    const put = await h
      .http()
      .put(`${API}/suppliers/${w.supplierId}/bank-account`)
      .set(w.sm.auth)
      .send({ bankName: 'Vietcombank', accountNo: '0071000123456', swiftBic: 'BFTVVNVX', currency: 'USD' })
      .expect(200);
    expect(put.body.status).toBe('pending_verification');
    expect(put.body.accountNoMasked).toBe('****3456');
    const raw = await h.db.one<{ account_no_enc: string }>(
      `SELECT account_no_enc FROM src.supplier_bank_account WHERE id = $1`,
      [put.body.id],
    );
    expect(raw!.account_no_enc).not.toContain('0071000123456');

    // The Sourcing Manager may enter but never verify.
    await h.http().post(`${API}/suppliers/${w.supplierId}/bank-account/verify`).set(w.sm.auth).expect(403);
    // A user who could do both is still stopped by maker-checker on their own change (§11.4).
    const both = await h.user([
      { role: 'SOURCING_MANAGER', scopeType: 'legal_entity', scopeId: w.fx.legalEntities.sg },
      { role: 'FINANCE_CONTROLLER' },
    ]);
    const other = await h
      .http()
      .post(`${API}/suppliers`)
      .set(both.auth)
      .send({
        supplierCode: `MK${Date.now() % 100000}`,
        legalName: 'Mill',
        supplierType: 'mill',
        countryCode: 'CN',
        currency: 'CNY',
      })
      .expect(201);
    await h
      .http()
      .put(`${API}/suppliers/${other.body.id}/bank-account`)
      .set(both.auth)
      .send({ bankName: 'BOC', accountNo: '6222000011112222', currency: 'CNY' })
      .expect(200);
    const self = await h.http().post(`${API}/suppliers/${other.body.id}/bank-account/verify`).set(both.auth);
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('WF_MAKER_CHECKER');

    const ok = await h
      .http()
      .post(`${API}/suppliers/${w.supplierId}/bank-account/verify`)
      .set(w.fc.auth)
      .send({})
      .expect(200);
    expect(ok.body.active.status).toBe('active');
    expect(ok.body.active.verifiedBy).toBe(w.fc.id);
    expect(ok.body.pending).toBeNull();
    const masked = await h
      .http()
      .get(`${API}/suppliers/${w.supplierId}/bank-account`)
      .set(w.sm.auth)
      .expect(200);
    expect(masked.body.active.accountNo).toBeUndefined();
    await h
      .http()
      .get(`${API}/suppliers/${w.supplierId}/bank-account?reveal=true`)
      .set(w.sm.auth)
      .expect(403);
    const full = await h
      .http()
      .get(`${API}/suppliers/${w.supplierId}/bank-account?reveal=true`)
      .set(w.fc.auth)
      .expect(200);
    expect(full.body.accountNo).toBe('0071000123456');
  });
});

describe('AC-07 bulk approval gate', () => {
  it('a finished-goods PO for a style colour without bulk approval cannot be submitted', async () => {
    const sc = await styleColour(h, w, false);
    const po = await fgPo(sc.styleColourId);
    expect(po.lines).toHaveLength(3);
    const r = await h.http().post(`${API}/purchase-orders/${po.id}/submit`).set(w.sm.auth);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('SRC_STYLE_NOT_BULK_APPROVED');
    await approveBulk(h, sc.styleColourId);
    const ok = await h.http().post(`${API}/purchase-orders/${po.id}/submit`).set(w.sm.auth).expect(200);
    expect(ok.body.status).toBe('pending_approval');
    // Founder approval; the creator can never approve (maker-checker), and first approval locks PIM bulk approval.
    await decide(ok.body.approvalRequestId).expect(200);
    const sc2 = await h.db.one<{ first_po_approved_at: Date | null }>(
      `SELECT first_po_approved_at FROM pim.style_colour WHERE id = $1`,
      [sc.styleColourId],
    );
    expect(sc2!.first_po_approved_at).not.toBeNull();
    const style = await h.db.one<{ referenced_at: Date | null }>(
      `SELECT referenced_at FROM pim.style WHERE id = $1`,
      [sc.styleId],
    );
    expect(style!.referenced_at).not.toBeNull();
    const done = await h.http().get(`${API}/purchase-orders/${po.id}`).set(w.sm.auth).expect(200);
    expect(done.body.status).toBe('approved');
    expect(done.body.documentFileId).toBeTruthy();
  });
});

describe('AC-08 founder-only price changes and PO revisions', () => {
  it('the Sourcing Manager amends quantities but gets 403 on unit_price; the Founder changes it with a revision', async () => {
    const sc = await styleColour(h, w, true);
    const po = await fgPo(sc.styleColourId);
    const line = po.lines[0]!;
    // Draft: quantity edit is fine, price edit is forbidden.
    const q = await h
      .http()
      .patch(`${API}/purchase-orders/${po.id}/lines/${line.id}`)
      .set(w.sm.auth)
      .send({ qtyOrdered: '150' })
      .expect(200);
    expect(q.body.lines[0].qtyOrdered).toBe('150.000');
    const p1 = await h
      .http()
      .patch(`${API}/purchase-orders/${po.id}/lines/${line.id}`)
      .set(w.sm.auth)
      .send({ unitPrice: '6.90' });
    expect(p1.status).toBe(403);
    const p2 = await h
      .http()
      .post(`${API}/purchase-orders/${po.id}/change-price`)
      .set(w.sm.auth)
      .send({ poLineId: line.id, unitPrice: '6.90' });
    expect(p2.status).toBe(403);

    const sub = await h.http().post(`${API}/purchase-orders/${po.id}/submit`).set(w.sm.auth).expect(200);
    await decide(sub.body.approvalRequestId).expect(200);
    await h.http().post(`${API}/purchase-orders/${po.id}/issue`).set(w.sm.auth).expect(200);

    // After approval: a quantity amendment needs re-approval and is recorded as a revision.
    const am = await h
      .http()
      .post(`${API}/purchase-orders/${po.id}/amend`)
      .set(w.sm.auth)
      .send({ reasonCode: 'DEMAND_CHANGE', lines: [{ poLineId: line.id, qtyOrdered: '180' }] })
      .expect(200);
    expect(am.body.pendingRevision.changeType).toBe('qty');
    const pending = await h.db.one<{ approval_request_id: string }>(
      `SELECT approval_request_id FROM src.po_revision WHERE id = $1`,
      [am.body.pendingRevision.id],
    );
    await decide(pending!.approval_request_id).expect(200);
    let cur = await h.http().get(`${API}/purchase-orders/${po.id}`).set(w.sm.auth).expect(200);
    expect(cur.body.lines[0].qtyOrdered).toBe('180.000');
    expect(cur.body.revisionNo).toBe(1);

    // Founder price change: applied at once, per style colour (all sizes), with a revision and an event.
    const fp = await h
      .http()
      .post(`${API}/purchase-orders/${po.id}/change-price`)
      .set(w.founder.auth)
      .send({ styleColourId: sc.styleColourId, unitPrice: '6.90', note: 'Renegotiated' })
      .expect(200);
    expect(fp.body.changedLines).toBe(3);
    cur = await h.http().get(`${API}/purchase-orders/${po.id}`).set(w.sm.auth).expect(200);
    expect(cur.body.lines.every((l: { unitPrice: string }) => l.unitPrice === '6.9000')).toBe(true);
    expect(cur.body.totalAmount).toBe('3312.0000'); // (180 + 200 + 100) × 6.90
    const revs = cur.body.revisions as { changeType: string; status: string; revisionNo: number }[];
    expect(revs.map((r) => [r.changeType, r.status])).toEqual([
      ['qty', 'applied'],
      ['price', 'applied'],
    ]);
    const ev = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM intg.outbox_event WHERE event_type = 'src.po.price_changed' AND aggregate_id = $1`,
      [po.id],
    );
    expect(ev!.n).toBe(1);
    const log = await h.http().get(`${API}/reports/price-changes`).set(w.founder.auth).expect(200);
    expect(log.body.some((r: { poId: string }) => r.poId === po.id)).toBe(true);
  });
});

describe('AC-09 contract expiry reminder', () => {
  it('a contract ending in 60 days triggers exactly one reminder to its owner', async () => {
    const owner = await h.user([{ role: 'SOURCING_LEAD' }]);
    const mk = async (endInDays: number) => {
      const c = await h
        .http()
        .post(`${API}/contracts`)
        .set(w.sm.auth)
        .send({
          supplierId: w.supplierId,
          contractNo: `C-${randomUUID().slice(0, 8).toUpperCase()}`,
          startDate: inDays(-300),
          endDate: inDays(endInDays),
          ownerUserId: owner.id,
          penaltyBasis: 'per_week',
          penaltyRatePct: '1',
          penaltyCapPct: '10',
          graceDays: 7,
        })
        .expect(201);
      await h.http().post(`${API}/contracts/${c.body.id}/activate`).set(w.sm.auth).expect(200);
      return c.body.id as string;
    };
    const due = await mk(60);
    const later = await mk(61);
    await h.runJob('src.contract_expiry_reminder');
    await h.runJob('src.contract_expiry_reminder');
    const count = async (id: string) =>
      (await h.db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM msg.message WHERE related_type = 'src.supplier_contract' AND related_id = $1 AND user_id = $2`,
        [id, owner.id],
      ))!.n;
    expect(await count(due)).toBe(1);
    expect(await count(later)).toBe(0);
    const smMsg = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM msg.message WHERE related_id = $1 AND user_id = $2`,
      [due, w.sm.id],
    );
    expect(smMsg!.n).toBe(1); // [ASM OD-49] the Sourcing Manager is copied
    const ev = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM intg.outbox_event WHERE event_type = 'src.contract.expiring' AND aggregate_id = $1`,
      [due],
    );
    expect(ev!.n).toBe(1);
  });
});

describe('AC-10 material PO unit conversions', () => {
  it('converts metres to kilograms and rolls with the material factors and ships to the supplier site', async () => {
    const r = await h
      .http()
      .post(`${API}/purchase-orders`)
      .set(w.sm.auth)
      .send({
        poType: 'material',
        supplierId: w.supplierId,
        legalEntityId: w.fx.legalEntities.sg,
        shipToLocationId: w.siteLocationId,
        exFactoryDate: inDays(30),
        materials: [{ materialId: w.materialId, qty: '1000', uom: 'M', unitPrice: '2.10' }],
      })
      .expect(201);
    const l = r.body.lines[0];
    expect(l.qtyBase).toBe('1000.000');
    expect(l.qtyConversions).toEqual({ KG: '330.000', ROLL: '20.000', YD: '1093.613' });
    expect(r.body.totalAmount).toBe('2100.0000');
    const bad = await h
      .http()
      .post(`${API}/purchase-orders`)
      .set(w.sm.auth)
      .send({
        poType: 'material',
        supplierId: w.supplierId,
        legalEntityId: w.fx.legalEntities.sg,
        shipToLocationId: w.fx.locations.wh,
        exFactoryDate: inDays(30),
        materials: [{ materialId: w.materialId, qty: '10', uom: 'ROLL', unitPrice: '100' }],
      });
    expect(bad.body.code).toBe('SRC_SHIP_TO_INVALID');
  });
});

describe('released and shipped quantity hooks (for QA and LGX, AC-14 support)', () => {
  it('ships no more than released, is idempotent per source and cancels only the unshipped balance', async () => {
    const po = await approvedPo(['100', '100', '100']);
    await h.http().post(`${API}/purchase-orders/${po.id}/issue`).set(w.sm.auth).expect(200);
    const svc = h.app.get(PoService);
    const lineId = po.lines[0]!.id;
    const lot = { type: 'qa.lot', id: randomUUID() };
    await RequestContext.asSystem(() => svc.recordReleased(lineId, '60', lot));
    await RequestContext.asSystem(() => svc.recordReleased(lineId, '60', lot)); // duplicate delivery
    expect((await svc.releasedQty(lineId)).qtyReleased).toBe('60.000');
    await expect(svc.assertShippable([{ poLineId: lineId, qty: '61' }])).rejects.toMatchObject({
      code: 'SRC_SHIP_EXCEEDS_RELEASED',
    });
    await expect(
      RequestContext.asSystem(() => svc.recordReleased(lineId, '50', { type: 'qa.lot', id: randomUUID() })),
    ).rejects.toMatchObject({ code: 'SRC_RELEASE_EXCEEDS_ORDER' });

    // QA event path
    await RequestContext.asSystem(() =>
      h.app.get(OutboxService).publish('qa.lot.released', 'qa.lot', randomUUID(), {
        lotId: randomUUID(),
        lines: [{ poLineId: po.lines[1]!.id, qty: '100' }],
      }),
    );
    await h.drainEvents();
    expect((await svc.releasedQty(po.lines[1]!.id)).shippable).toBe('100.000');

    const ship = { type: 'lgx.shipment', id: randomUUID() };
    await RequestContext.asSystem(() => svc.recordShipped(lineId, '60', ship));
    await RequestContext.asSystem(() => svc.recordShipped(lineId, '60', ship));
    let cur = await h.http().get(`${API}/purchase-orders/${po.id}`).set(w.sm.auth).expect(200);
    expect(cur.body.status).toBe('partially_shipped');
    expect(cur.body.lines[0].qtyShipped).toBe('60.000');

    const full = await h
      .http()
      .post(`${API}/purchase-orders/${po.id}/cancel`)
      .set(w.sm.auth)
      .send({ reasonCode: 'DEMAND_CHANGE' });
    expect(full.status).toBe(422);
    await h
      .http()
      .post(`${API}/purchase-orders/${po.id}/cancel-balance`)
      .set(w.sm.auth)
      .send({ reasonCode: 'DEMAND_CHANGE' })
      .expect(200);
    cur = await h.http().get(`${API}/purchase-orders/${po.id}`).set(w.sm.auth).expect(200);
    expect(cur.body.status).toBe('shipped');
    expect(cur.body.lines.map((l: { qtyCancelled: string }) => l.qtyCancelled)).toEqual([
      '40.000',
      '100.000',
      '100.000',
    ]);
    expect(cur.body.totalAmount).toBe('450.0000');
    expect((await svc.releasedQty(po.lines[1]!.id)).shippable).toBe('0.000');
  });
});

describe('PO document, issue and in-flight capture', () => {
  it('issues the stored PO document to the supplier', async () => {
    const po = await approvedPo();
    const iss = await h.http().post(`${API}/purchase-orders/${po.id}/issue`).set(w.sm.auth).expect(200);
    expect(iss.body.status).toBe('issued');
    expect(iss.body.emailed).toBe(true);
    const doc = await h.http().get(`${API}/purchase-orders/${po.id}/pdf`).set(w.sm.auth).expect(200);
    expect(doc.body.url).toBeTruthy();
    const f = await h.db.one<{ mime_type: string; status: string }>(
      `SELECT mime_type, status FROM doc.file_object WHERE id = $1`,
      [doc.body.fileId],
    );
    expect(f).toMatchObject({ mime_type: 'text/html', status: 'stored' });
    const msg = await h.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM msg.message WHERE related_id = $1 AND rendered_subject LIKE '%' || $2 || '%'`,
      [po.id, po.poNo],
    );
    expect(msg!.n).toBe(1);
    const terms = await h.app.get(PoService).deliveryTerms(po.id);
    expect(terms.exFactoryDate).toBe(inDays(90));
  });

  it('captures an in-flight PO as legacy_capture without the approval workflow', async () => {
    const sc = await styleColour(h, w, false);
    const r = await h
      .http()
      .post(`${API}/purchase-orders/legacy-capture`)
      .set(w.sm.auth)
      .send({
        poType: 'finished_goods',
        supplierId: w.supplierId,
        legalEntityId: w.fx.legalEntities.sg,
        shipToLocationId: w.fx.locations.wh,
        exFactoryDate: inDays(20),
        legacyPoNo: `OLD-${randomUUID().slice(0, 6).toUpperCase()}`,
        status: 'in_production',
        matrix: [
          {
            styleColourId: sc.styleColourId,
            unitPrice: '5',
            sizes: [{ sizeId: w.sizes[1]!.id, qty: '500' }],
          },
        ],
      })
      .expect(201);
    expect(r.body.legacyCapture).toBe(true);
    expect(r.body.status).toBe('in_production');
    const late = await h
      .http()
      .get(`${API}/reports/late-pos?asOf=${inDays(40)}`)
      .set(w.sm.auth)
      .expect(200);
    expect(late.body.some((x: { id: string }) => x.id === r.body.id)).toBe(true);
  });

  it('only the Sourcing Manager creates POs: the Founder gets 403', async () => {
    const r = await h
      .http()
      .post(`${API}/purchase-orders`)
      .set(w.founder.auth)
      .send({
        poType: 'service',
        supplierId: w.supplierId,
        shipToLocationId: w.fx.locations.wh,
        services: [],
      });
    expect(r.status).toBe(403);
  });
});
