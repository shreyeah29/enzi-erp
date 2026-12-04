import { randomUUID } from 'node:crypto';
import { uuidv7 } from '@enzi/domain-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FilesService } from '../src/platform/doc/files.service.js';
import { Harness, uniq, type Fixture } from './support/harness.js';
import { account, rate, seedChart, supplier } from './support/fin.js';

const h = new Harness();
type U = Awaited<ReturnType<Harness['user']>>;
let fx: Fixture;
let founder: U, fc: U, fc2: U, ap: U, sm: U, reviewer: U;
let sgBank: string;

const api = (path: string) => `/api/v1/admin${path}`;

async function invoice(
  supplierId: string,
  amount: string,
  invoiceDate: string,
  extra: Record<string, unknown> = {},
  legalEntityId = fx.legalEntities.sg,
) {
  const r = await h
    .http()
    .post(api('/supplier-invoices'))
    .set(ap.auth)
    .send({
      legalEntityId,
      supplierId,
      supplierInvoiceNo: uniq('INV-'),
      invoiceType: 'fg',
      invoiceDate,
      dueDate: invoiceDate,
      lines: [{ description: 'Leggings', qty: '100', unitPrice: (Number(amount) / 100).toFixed(4) }],
      ...extra,
    });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; amountTotal: string; matchStatus: string; hold: boolean; dueDate: string };
}

async function approvedInvoice(supplierId: string, amount: string, invoiceDate: string) {
  const inv = await invoice(supplierId, amount, invoiceDate);
  const r = await h
    .http()
    .post(api(`/supplier-invoices/${inv.id}/approve`))
    .set(fc.auth);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return inv.id;
}

async function journalsFor(sourceType: string, sourceId: string) {
  return h.db.query<{
    id: string;
    journal_no: string;
    legal_entity_id: string;
    status: string;
    journal_date: string;
  }>(`SELECT * FROM fin.journal_entry WHERE source_type = $1 AND source_id = $2 ORDER BY created_at`, [
    sourceType,
    sourceId,
  ]);
}

async function lines(journalId: string) {
  return h.db.query<{
    line_role: string;
    debit: string;
    credit: string;
    txn_currency: string;
    txn_amount: string;
  }>(
    `SELECT line_role, debit, credit, txn_currency, txn_amount FROM fin.journal_line WHERE journal_id = $1 ORDER BY line_no`,
    [journalId],
  );
}

async function tb(legalEntityId: string, asOf: string) {
  const r = await h
    .http()
    .get(api(`/reports/trial-balance?legalEntityId=${legalEntityId}&asOf=${asOf}`))
    .set(fc.auth)
    .expect(200);
  return r.body as {
    balanced: boolean;
    totalDebit: string;
    totalCredit: string;
    lines: { code: string; balanceDebit: string; balanceCredit: string }[];
  };
}

const bal = (t: Awaited<ReturnType<typeof tb>>, code: string) => {
  const l = t.lines.find((x) => x.code === code);
  return l ? Number(l.balanceDebit) - Number(l.balanceCredit) : 0;
};

async function payRun(invoiceIds: string[], runDate: string) {
  const run = await h.http().post(api('/payment-runs')).set(ap.auth).send({
    legalEntityId: fx.legalEntities.sg,
    bankAccountId: sgBank,
    runDate,
    dueBy: runDate,
    supplierInvoiceIds: invoiceIds,
  });
  expect(run.status, JSON.stringify(run.body)).toBe(201);
  await h
    .http()
    .post(api(`/payment-runs/${run.body.id}/submit`))
    .set(ap.auth)
    .expect(200);
  return run.body as { id: string; runNo: string; lines: { id: string; supplierInvoiceId: string }[] };
}

beforeAll(async () => {
  await h.start();
  fx = await h.org();
  founder = await h.user([{ role: 'FOUNDER' }]);
  fc = await h.user([{ role: 'FINANCE_CONTROLLER' }]);
  fc2 = await h.user([{ role: 'FINANCE_CONTROLLER' }]);
  ap = await h.user([
    { role: 'AP_ACCOUNTANT', scopeType: 'legal_entity', scopeId: fx.legalEntities.sg },
    { role: 'AP_ACCOUNTANT', scopeType: 'legal_entity', scopeId: fx.legalEntities.in },
  ]);
  sm = await h.user([{ role: 'SOURCING_MANAGER', scopeType: 'legal_entity', scopeId: fx.legalEntities.sg }]);
  reviewer = await h.user([{ role: 'EXTERNAL_REVIEWER' }]);
  await seedChart(h, fc, fx.legalEntities.sg);
  await seedChart(h, fc, fx.legalEntities.in);
  const b = await h
    .http()
    .post(api('/bank-accounts'))
    .set(fc.auth)
    .send({
      legalEntityId: fx.legalEntities.sg,
      code: 'DBS-SGD',
      bankName: 'DBS',
      accountNoMasked: '****1234',
      currency: 'SGD',
    })
    .expect(201);
  sgBank = b.body.id;
  await rate(h, 'USD', 'SGD', '2026-03-01', '1.30');
  await rate(h, 'USD', 'SGD', '2026-04-15', '1.35');
  await rate(h, 'USD', 'SGD', '2026-04-30', '1.40');
  await rate(h, 'SGD', 'INR', '2026-04-01', '62');
});
afterAll(() => h.stop());

describe('FIN chart of accounts and posting rules', () => {
  it('seeds a chart of accounts per entity from the template, idempotently', async () => {
    const again = await seedChart(h, fc, fx.legalEntities.sg);
    expect(again).toMatchObject({ accountsCreated: 0, rulesCreated: 0 });
    const accts = await h
      .http()
      .get(api(`/accounts?legalEntityId=${fx.legalEntities.sg}`))
      .set(reviewer.auth)
      .expect(200);
    expect(accts.body.find((a: { code: string }) => a.code === '2100')).toMatchObject({
      isControl: true,
      systemRole: 'ap',
    });
    const rules = await h
      .http()
      .get(api(`/posting-rules?legalEntityId=${fx.legalEntities.sg}&eventType=hr.expense_claim.approved`))
      .set(fc.auth)
      .expect(200);
    expect(rules.body.map((r: { lineRole: string }) => r.lineRole).sort()).toEqual([
      'employee_expense',
      'employee_payable',
    ]);
    // AP cannot set up the chart
    await h
      .http()
      .post(api('/accounts/seed'))
      .set(ap.auth)
      .send({ legalEntityId: fx.legalEntities.sg })
      .expect(403);
  });

  it('posting-rule changes need TAX_CONFIG_CHANGE approval before they apply', async () => {
    const acct = await h
      .http()
      .post(api('/accounts'))
      .set(fc.auth)
      .send({
        legalEntityId: fx.legalEntities.in,
        code: '6110',
        name: 'Field travel',
        accountType: 'expense',
      })
      .expect(201);
    const p = await h
      .http()
      .post(api('/posting-rules'))
      .set(fc.auth)
      .send({
        legalEntityId: fx.legalEntities.in,
        eventType: 'hr.expense_claim.approved',
        lineRole: 'employee_expense',
        side: 'debit',
        accountId: acct.body.id,
        validFrom: '2026-07-01',
      })
      .expect(201);
    expect(p.body.status).toBe('pending_approval');
    await h
      .http()
      .post(`/api/v1/admin/approvals/${p.body.approvalRequestId}/decision`)
      .set(reviewer.auth)
      .send({ decision: 'approve' })
      .expect(200);
    const rules = await h
      .http()
      .get(api(`/posting-rules?legalEntityId=${fx.legalEntities.in}&eventType=hr.expense_claim.approved`))
      .set(fc.auth)
      .expect(200);
    const exp = rules.body.filter(
      (r: { lineRole: string; status: string }) => r.lineRole === 'employee_expense',
    );
    expect(exp.find((r: { validFrom: string }) => r.validFrom === '2026-07-01').status).toBe('approved');
    expect(exp.find((r: { validFrom: string }) => r.validFrom !== '2026-07-01').validTo).toBe('2026-06-30');
  });

  it('posts hr.expense_claim.approved through the outbox, and parks events for an entity without rules', async () => {
    const claimIn = randomUUID();
    const claimThird = randomUUID();
    const { OutboxService } = await import('../src/platform/outbox/outbox.service.js');
    const outbox = h.app.get(OutboxService);
    await h.db.tx(async () => {
      for (const [id, le] of [
        [claimIn, fx.legalEntities.in],
        [claimThird, fx.legalEntities.third],
      ] as const)
        await outbox.publish('hr.expense_claim.approved', 'hr.expense_claim', id, {
          claimNo: uniq('CLM'),
          legalEntityId: le,
          claimDate: '2026-08-05',
          totalBase: '4200.50',
          baseCurrency: 'INR',
        });
    });
    await h.drainEvents();
    const [j] = await journalsFor('hr.expense_claim', claimIn);
    expect(j).toBeDefined();
    const ls = await lines(j!.id);
    // the new (approved, effective 1 July) rule is used for an August claim
    expect(ls.map((l) => [l.line_role, l.debit, l.credit])).toEqual([
      ['employee_expense', '4200.5000', '0.0000'],
      ['employee_payable', '0.0000', '4200.5000'],
    ]);
    const parked = await h.db.query<{ id: string; status: string; error_code: string }>(
      `SELECT u.id, u.status, u.error_code FROM fin.unposted_event u
         JOIN intg.outbox_event o ON o.id = u.event_id
        WHERE u.legal_entity_id = $1 AND o.aggregate_id = $2`,
      [fx.legalEntities.third, claimThird],
    );
    expect(parked[0]).toMatchObject({ status: 'pending', error_code: 'FIN_POSTING_RULES_MISSING' });
    await seedChart(h, fc, fx.legalEntities.third);
    await h.runJob('fin.unposted_retry');
    expect((await journalsFor('hr.expense_claim', claimThird)).length).toBe(1);
    const after = await h.db.one<{ status: string }>(`SELECT status FROM fin.unposted_event WHERE id = $1`, [
      parked[0]!.id,
    ]);
    expect(after!.status).toBe('posted');
  });
});

describe('FIN journals', () => {
  it('manual journals must balance, avoid control accounts and pass MANUAL_JOURNAL maker-checker; reversal corrects', async () => {
    const le = fx.legalEntities.in;
    const travel = await account(h, le, 'employee_expense');
    const bank = await account(h, le, 'bank');
    const apAcct = await account(h, le, 'ap');
    const bad = await h
      .http()
      .post(api('/journals'))
      .set(fc.auth)
      .send({
        legalEntityId: le,
        journalDate: '2026-05-10',
        narration: 'Unbalanced',
        lines: [
          { accountId: travel, debit: '100' },
          { accountId: bank, credit: '90' },
        ],
      });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('FIN_JOURNAL_UNBALANCED');
    const ctl = await h
      .http()
      .post(api('/journals'))
      .set(fc.auth)
      .send({
        legalEntityId: le,
        journalDate: '2026-05-10',
        narration: 'Into AP',
        lines: [
          { accountId: apAcct, debit: '100' },
          { accountId: bank, credit: '100' },
        ],
      });
    expect(ctl.body.code).toBe('FIN_CONTROL_ACCOUNT');
    await h
      .http()
      .post(api('/journals'))
      .set(ap.auth)
      .send({ legalEntityId: le, journalDate: '2026-05-10', narration: 'x', lines: [] })
      .expect(403);

    const j = await h
      .http()
      .post(api('/journals'))
      .set(fc.auth)
      .send({
        legalEntityId: le,
        journalDate: '2026-05-10',
        narration: 'Reclass travel paid from bank',
        lines: [
          { accountId: travel, debit: '1500', costCentre: 'SOURCING' },
          { accountId: bank, credit: '1500' },
        ],
      })
      .expect(201);
    expect(j.body.status).toBe('pending_approval');
    const before = await tb(le, '2026-05-31');
    const own = await h
      .http()
      .post(`/api/v1/admin/approvals/${j.body.approvalRequestId}/decision`)
      .set(fc.auth)
      .send({ decision: 'approve' });
    expect(own.status).toBe(403);
    expect(own.body.code).toBe('WF_MAKER_CHECKER');
    await h
      .http()
      .post(`/api/v1/admin/approvals/${j.body.approvalRequestId}/decision`)
      .set(fc2.auth)
      .send({ decision: 'approve' })
      .expect(200);
    const posted = await h
      .http()
      .get(api(`/journals/${j.body.id}`))
      .set(reviewer.auth)
      .expect(200);
    expect(posted.body.status).toBe('posted');
    const after = await tb(le, '2026-05-31');
    expect(bal(after, '6100') - bal(before, '6100')).toBe(1500);

    // immutable: the database refuses edits to posted lines
    await expect(
      h.db.query(`UPDATE fin.journal_line SET debit = 1 WHERE journal_id = $1`, [j.body.id]),
    ).rejects.toThrow(/immutable/);
    const rev = await h
      .http()
      .post(api(`/journals/${j.body.id}/reverse`))
      .set(fc.auth)
      .send({ reason: 'Wrong cost centre' })
      .expect(200);
    expect(rev.body.reversal.kind).toBe('reversal');
    expect((await tb(le, '2026-05-31')).balanced).toBe(true);
    expect(bal(await tb(le, '2026-05-31'), '6100')).toBe(bal(before, '6100'));
    const again = await h
      .http()
      .post(api(`/journals/${j.body.id}/reverse`))
      .set(fc.auth)
      .send({ reason: 'Again' });
    expect(again.status).toBe(409);
  });
});

describe('FIN AP, payment runs and FX (W5)', () => {
  it('3-way match: a price or quantity variance puts the invoice on hold; due date comes from the payment term', async () => {
    const term = uuidv7();
    await h.db.query(`INSERT INTO src.payment_term (id, code, description) VALUES ($1,$2,'45 days')`, [
      term,
      uniq('N'),
    ]);
    await h.db.query(
      `INSERT INTO src.payment_term_line (id, term_id, seq, percent, trigger, days_after) VALUES ($1,$2,1,100,'invoice_date',45)`,
      [uuidv7(), term],
    );
    const s = await supplier(h, 'USD', { requester: fc.id, verifier: fc2.id }, { paymentTermId: term });
    const poLine = randomUUID();
    const ok = await invoice(s.id, '1000', '2026-03-10', {
      dueDate: undefined,
      lines: [
        {
          description: 'Tee',
          qty: '100',
          unitPrice: '10',
          poLineId: poLine,
          receiptId: randomUUID(),
          expectedUnitPrice: '10',
          receivedQty: '100',
        },
      ],
    });
    expect(ok).toMatchObject({ matchStatus: 'matched', hold: false, dueDate: '2026-04-24' });
    const varianceInv = await invoice(s.id, '1100', '2026-03-10', {
      lines: [
        {
          description: 'Tee',
          qty: '100',
          unitPrice: '11',
          poLineId: poLine,
          expectedUnitPrice: '10',
          receivedQty: '100',
        },
      ],
    });
    expect(varianceInv).toMatchObject({ matchStatus: 'variance', hold: true });
    await h
      .http()
      .post(api(`/supplier-invoices/${varianceInv.id}/approve`))
      .set(fc.auth)
      .expect(200);
    // on hold: not payable
    const r = await h
      .http()
      .post(api('/payment-runs'))
      .set(ap.auth)
      .send({
        legalEntityId: fx.legalEntities.sg,
        bankAccountId: sgBank,
        runDate: '2026-04-30',
        dueBy: '2026-04-30',
        supplierInvoiceIds: [varianceInv.id],
      });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('FIN_RUN_INVOICE_NOT_PAYABLE');
    // duplicate supplier invoice number
    const dup = await h
      .http()
      .post(api('/supplier-invoices'))
      .set(ap.auth)
      .send({
        legalEntityId: fx.legalEntities.sg,
        supplierId: s.id,
        supplierInvoiceNo: (await h.db.one<{ supplier_invoice_no: string }>(
          `SELECT supplier_invoice_no FROM fin.supplier_invoice WHERE id = $1`,
          [ok.id],
        ))!.supplier_invoice_no,
        invoiceType: 'fg',
        invoiceDate: '2026-03-10',
        lines: [{ description: 'x', qty: '1', unitPrice: '1' }],
      });
    expect(dup.status).toBe(409);
    // the AP accountant cannot approve, and the Sourcing manager can only read
    await h
      .http()
      .post(api(`/supplier-invoices/${ok.id}/approve`))
      .set(ap.auth)
      .expect(403);
    await h
      .http()
      .get(api(`/supplier-invoices/${ok.id}`))
      .set(sm.auth)
      .expect(200);
  });

  it('AC-22 a payment run for SG exports a bank list; confirming at the payment-date rate posts realised FX gain or loss', async () => {
    const s = await supplier(h, 'USD', { requester: fc.id, verifier: fc2.id });
    const invId = await approvedInvoice(s.id, '1000', '2026-03-10');
    const invJ = (await journalsFor('fin.supplier_invoice', invId))[0]!;
    expect((await lines(invJ.id)).map((l) => [l.line_role, l.debit, l.credit])).toEqual([
      ['purchases', '1300.0000', '0.0000'],
      ['ap', '0.0000', '1300.0000'],
    ]);

    const run = await payRun([invId], '2026-04-15');
    // the preparer cannot approve; the Finance Controller can
    await h
      .http()
      .post(api(`/payment-runs/${run.id}/approve`))
      .set(ap.auth)
      .send({})
      .expect(403);
    const appr = await h
      .http()
      .post(api(`/payment-runs/${run.id}/approve`))
      .set(fc.auth)
      .send({ comment: 'OK' })
      .expect(200);
    expect(appr.body.status).toBe('approved');
    expect(appr.body.lines[0].bankSnapshot).toMatchObject({
      bankName: 'Bank of China',
      accountNoMasked: '****6789',
    });
    const ev = await h.db.one(
      `SELECT 1 FROM intg.outbox_event WHERE event_type = 'fin.payment_run.approved' AND aggregate_id = $1`,
      [run.id],
    );
    expect(ev).toBeDefined();

    // confirming before the bank list is exported is not allowed
    const early = await h
      .http()
      .post(api(`/payment-runs/${run.id}/confirm`))
      .set(ap.auth)
      .send({ paidOn: '2026-04-15', bankReference: 'DBS-1' });
    expect(early.status).toBe(422);

    const exp = await h
      .http()
      .post(api(`/payment-runs/${run.id}/export-bank-file`))
      .set(ap.auth)
      .expect(200);
    expect(exp.body.status).toBe('exported');
    const file = await h.db.one<{ storage_key: string; status: string; mime_type: string }>(
      `SELECT storage_key, status, mime_type FROM doc.file_object WHERE id = $1`,
      [exp.body.file.id],
    );
    expect(file).toMatchObject({ status: 'stored', mime_type: 'text/csv' });
    const csv = (await h.app.get(FilesService).storage.get(file!.storage_key)).toString('utf8');
    expect(csv.split('\r\n')[0]).toContain('payee_account');
    expect(csv).toContain(s.code);
    expect(csv).toContain('1000.00');
    expect(csv).not.toContain('enc:test');

    const conf = await h
      .http()
      .post(api(`/payment-runs/${run.id}/confirm`))
      .set(ap.auth)
      .send({ paidOn: '2026-04-15', bankReference: 'DBS-TT-0415' })
      .expect(200);
    expect(conf.body.status).toBe('confirmed');
    expect(conf.body.realisedFxGainLoss).toBe('50.0000'); // 1000 USD × (1.35 − 1.30): a loss
    expect(conf.body.lines[0]).toMatchObject({
      fxRateOnPaymentDate: '1.35000000',
      amountFunctional: '1350.0000',
    });
    const [pj] = await journalsFor('fin.payment_run', run.id);
    expect((await lines(pj!.id)).map((l) => [l.line_role, l.debit, l.credit])).toEqual([
      ['ap', '1300.0000', '0.0000'],
      ['bank', '0.0000', '1350.0000'],
      ['fx_realised', '50.0000', '0.0000'],
    ]);
    const inv = await h
      .http()
      .get(api(`/supplier-invoices/${invId}`))
      .set(fc.auth)
      .expect(200);
    expect(inv.body).toMatchObject({ status: 'paid', amountOpen: '0.0000' });
  });

  it('a payment-date rate below the invoice rate posts a realised gain; bank-rejected lines return to due', async () => {
    const s = await supplier(h, 'USD', { requester: fc.id, verifier: fc2.id });
    const a = await approvedInvoice(s.id, '2000', '2026-04-16'); // carried at 1.35
    const b = await approvedInvoice(s.id, '500', '2026-04-16');
    const run = await payRun([a, b], '2026-04-20');
    await h
      .http()
      .post(api(`/payment-runs/${run.id}/approve`))
      .set(fc.auth)
      .send({})
      .expect(200);
    await h
      .http()
      .post(api(`/payment-runs/${run.id}/export-bank-file`))
      .set(ap.auth)
      .expect(200);
    const lineB = run.lines.find((l) => l.supplierInvoiceId === b)!;
    const conf = await h
      .http()
      .post(api(`/payment-runs/${run.id}/confirm`))
      .set(ap.auth)
      .send({
        paidOn: '2026-04-20',
        bankReference: 'DBS-TT-0420',
        fxRates: { USD: '1.33' },
        rejectedLineIds: [lineB.id],
      })
      .expect(200);
    expect(conf.body.realisedFxGainLoss).toBe('-40.0000'); // 2000 × (1.33 − 1.35)
    expect(conf.body.lines.find((l: { id: string }) => l.id === lineB.id).status).toBe('rejected');
    const [pj] = await journalsFor('fin.payment_run', run.id);
    expect((await lines(pj!.id)).find((l) => l.line_role === 'fx_realised')).toMatchObject({
      debit: '0.0000',
      credit: '40.0000',
    });
    // the rejected invoice is due again and can go into the next run
    const inv = await h
      .http()
      .get(api(`/supplier-invoices/${b}`))
      .set(fc.auth)
      .expect(200);
    expect(inv.body.status).toBe('approved');
    const next = await payRun([b], '2026-04-22');
    expect(next.lines.length).toBe(1);
    await h
      .http()
      .post(api(`/payment-runs/${next.id}/cancel`))
      .set(ap.auth)
      .expect(422); // pending approval
  });

  it('suppliers whose bank details changed in the last 24 h are locked out; large runs need the Founder too', async () => {
    const fresh = await supplier(h, 'USD', { requester: fc.id, verifier: fc2.id }, { verifiedHoursAgo: 2 });
    const inv = await approvedInvoice(fresh.id, '100', '2026-04-16');
    const r = await h
      .http()
      .post(api('/payment-runs'))
      .set(ap.auth)
      .send({
        legalEntityId: fx.legalEntities.sg,
        bankAccountId: sgBank,
        runDate: '2026-04-21',
        dueBy: '2026-04-21',
        supplierInvoiceIds: [inv],
      });
    expect(r.status).toBe(422);
    expect(JSON.parse(r.body.detail).reason).toBe('supplier_bank_changed_within_24h');

    const big = await supplier(h, 'USD', { requester: fc.id, verifier: fc2.id });
    const bigInv = await approvedInvoice(big.id, '60000', '2026-04-16'); // 81,000 SGD > 50,000 threshold
    const run = await payRun([bigInv], '2026-04-21');
    const step1 = await h
      .http()
      .post(api(`/payment-runs/${run.id}/approve`))
      .set(fc.auth)
      .send({})
      .expect(200);
    expect(step1.body.status).toBe('pending_approval');
    const step2 = await h
      .http()
      .post(api(`/payment-runs/${run.id}/approve`))
      .set(founder.auth)
      .send({})
      .expect(200);
    expect(step2.body.status).toBe('approved');
    await h
      .http()
      .post(api(`/payment-runs/${run.id}/cancel`))
      .set(ap.auth)
      .expect(200);
  });

  it('debit notes reduce the invoice; write-offs need WRITE_OFF approval', async () => {
    const s = await supplier(h, 'USD', { requester: fc.id, verifier: fc2.id });
    const invId = await approvedInvoice(s.id, '1000', '2026-04-16');
    const dn = await h
      .http()
      .post(api('/debit-notes'))
      .set(ap.auth)
      .send({
        legalEntityId: fx.legalEntities.sg,
        supplierId: s.id,
        supplierInvoiceId: invId,
        reason: 'penalty',
        noteDate: '2026-04-17',
        amount: '150',
      })
      .expect(201);
    await h
      .http()
      .post(api(`/debit-notes/${dn.body.id}/approve`))
      .set(fc.auth)
      .expect(200);
    const [dj] = await journalsFor('fin.debit_note', dn.body.id);
    expect((await lines(dj!.id)).map((l) => [l.line_role, l.debit, l.credit])).toEqual([
      ['ap', '202.5000', '0.0000'],
      ['other_income', '0.0000', '202.5000'],
    ]);
    let inv = await h
      .http()
      .get(api(`/supplier-invoices/${invId}`))
      .set(fc.auth)
      .expect(200);
    expect(inv.body).toMatchObject({ status: 'partially_paid', amountOpen: '850.0000' });

    const wo = await h
      .http()
      .post(api('/write-offs'))
      .set(ap.auth)
      .send({
        subjectType: 'supplier_invoice',
        subjectId: invId,
        writeOffDate: '2026-04-18',
        amount: '850',
        reason: 'Supplier waived balance',
      })
      .expect(201);
    expect(wo.body.status).toBe('pending_approval');
    await h
      .http()
      .post(`/api/v1/admin/approvals/${wo.body.approvalRequestId}/decision`)
      .set(fc.auth)
      .send({ decision: 'approve' })
      .expect(200);
    inv = await h
      .http()
      .get(api(`/supplier-invoices/${invId}`))
      .set(fc.auth)
      .expect(200);
    expect(inv.body).toMatchObject({ status: 'paid', amountOpen: '0.0000', amountWrittenOff: '850.0000' });
    const w = await h
      .http()
      .get(api(`/write-offs/${wo.body.id}`))
      .set(fc.auth)
      .expect(200);
    expect(w.body.status).toBe('posted');
  });

  it('trial balance balances after invoice → payment run → FX, including the month-end revaluation and its reversal', async () => {
    const sg = fx.legalEntities.sg;
    const s = await supplier(h, 'USD', { requester: fc.id, verifier: fc2.id });
    await approvedInvoice(s.id, '400', '2026-04-25'); // open at month end, carried at 1.35
    const april = await tb(sg, '2026-04-30');
    expect(april.balanced).toBe(true);
    expect(Number(april.totalDebit)).toBeGreaterThan(0);
    expect(bal(april, '7100')).toBe(10); // realised: +50 loss − 40 gain

    const rv = await h
      .http()
      .post(api('/fx-revaluations'))
      .set(fc.auth)
      .send({ legalEntityId: sg, periodEnd: '2026-04-30' })
      .expect(201);
    // every open USD invoice is revalued from its carrying rate to 1.40
    expect(Number(rv.body.netAmount)).toBeGreaterThan(0);
    const dup = await h
      .http()
      .post(api('/fx-revaluations'))
      .set(fc.auth)
      .send({ legalEntityId: sg, periodEnd: '2026-04-30' });
    expect(dup.status).toBe(409);
    const afterReval = await tb(sg, '2026-04-30');
    expect(afterReval.balanced).toBe(true);
    expect(bal(afterReval, '7200')).toBe(Number(rv.body.netAmount));
    expect(bal(afterReval, '2100')).toBe(bal(april, '2100') - Number(rv.body.netAmount));
    const may1 = await tb(sg, '2026-05-01');
    expect(may1.balanced).toBe(true);
    expect(bal(may1, '7200')).toBe(0); // auto-reversed on day 1
    expect(bal(may1, '2100')).toBe(bal(april, '2100'));
  });
});

describe('FIN intercompany and landed cost', () => {
  it('AC-19 groundwork: an SG → IN intercompany invoice at cost plus markup creates mirrored entries in both entities', async () => {
    const shipment = randomUUID();
    const body = {
      sellerEntityId: fx.legalEntities.sg,
      buyerEntityId: fx.legalEntities.in,
      shipmentId: shipment,
      invoiceDate: '2026-04-20',
      lines: [
        { skuId: randomUUID(), qty: '10', unitCost: '20' },
        { skuId: randomUUID(), qty: '5', unitCost: '10' },
      ],
    };
    const r = await h.http().post(api('/intercompany-invoices')).set(fc.auth).send(body).expect(201);
    expect(r.body).toMatchObject({
      currency: 'SGD',
      markupPct: '10.0000',
      total: '275.0000',
      transferPriceMethod: 'cost_plus',
    });
    const again = await h.http().post(api('/intercompany-invoices')).set(fc.auth).send(body).expect(201);
    expect(again.body.id).toBe(r.body.id);

    const js = await journalsFor('fin.intercompany_invoice', r.body.id);
    expect(js.map((j) => j.legal_entity_id).sort()).toEqual(
      [fx.legalEntities.sg, fx.legalEntities.in].sort(),
    );
    const sgJ = js.find((j) => j.legal_entity_id === fx.legalEntities.sg)!;
    const inJ = js.find((j) => j.legal_entity_id === fx.legalEntities.in)!;
    expect((await lines(sgJ.id)).map((l) => [l.line_role, l.debit, l.credit])).toEqual([
      ['ic_receivable', '275.0000', '0.0000'],
      ['ic_revenue', '0.0000', '275.0000'],
    ]);
    const inLines = await lines(inJ.id);
    expect(inLines.map((l) => [l.line_role, l.debit, l.credit, l.txn_currency, l.txn_amount])).toEqual([
      ['inventory', '17050.0000', '0.0000', 'SGD', '275.0000'],
      ['ic_payable', '0.0000', '17050.0000', 'SGD', '275.0000'],
    ]);
    // mirrored balances: SG receivable (SGD) = IN payable in transaction currency
    expect(bal(await tb(fx.legalEntities.sg, '2026-04-30'), '1250')).toBeGreaterThanOrEqual(275);
    expect((await tb(fx.legalEntities.in, '2026-04-30')).balanced).toBe(true);
    const ageing = await h
      .http()
      .get(api(`/reports/ap-ageing?legalEntityId=${fx.legalEntities.in}&asOf=2026-04-30`))
      .set(fc.auth)
      .expect(200);
    expect(ageing.body.lines.find((l: { id: string }) => l.id === r.body.id)).toMatchObject({
      kind: 'intercompany',
      openFunctional: '17050.0000',
    });
  });

  it('AC-20 groundwork: landed cost posts to inventory; the final posting reverses the accrual', async () => {
    const shipment = randomUUID();
    const le = fx.legalEntities.in;
    const acc = await h
      .http()
      .post(api('/landed-cost-postings'))
      .set(fc.auth)
      .send({
        legalEntityId: le,
        shipmentId: shipment,
        kind: 'accrual',
        postingDate: '2026-04-22',
        freightAmount: '5000',
        dutyAmount: '12000',
      })
      .expect(201);
    const fin = await h
      .http()
      .post(api('/landed-cost-postings'))
      .set(fc.auth)
      .send({
        legalEntityId: le,
        shipmentId: shipment,
        kind: 'final',
        postingDate: '2026-04-28',
        freightAmount: '5200',
        dutyAmount: '12000',
        otherAmount: '300',
      })
      .expect(201);
    const js = await journalsFor('lgx.shipment', shipment);
    expect(js.map((j) => j.status)).toEqual(['reversed', 'posted']);
    const fl = await lines(fin.body.journalId);
    expect(fl.map((l) => [l.line_role, l.debit, l.credit])).toEqual([
      ['inventory', '17500.0000', '0.0000'],
      ['landed_cost_accrual', '0.0000', '5500.0000'],
      ['duty_payable', '0.0000', '12000.0000'],
    ]);
    const old = await h.db.one<{ status: string }>(
      `SELECT status FROM fin.landed_cost_posting WHERE id = $1`,
      [acc.body.id],
    );
    expect(old!.status).toBe('superseded');
    await h
      .http()
      .post(api('/landed-cost-postings'))
      .set(ap.auth)
      .send({
        legalEntityId: le,
        shipmentId: randomUUID(),
        kind: 'accrual',
        postingDate: '2026-04-22',
        freightAmount: '1',
      })
      .expect(403);
  });
});

describe('FIN month-end close (§6.16)', () => {
  it('the checklist blocks close until runs are confirmed and FX is revalued; closed periods refuse postings', async () => {
    const o = await h.org();
    await seedChart(h, fc, o.legalEntities.sg);
    const bank = await h
      .http()
      .post(api('/bank-accounts'))
      .set(fc.auth)
      .send({
        legalEntityId: o.legalEntities.sg,
        code: 'DBS',
        bankName: 'DBS',
        accountNoMasked: '****9',
        currency: 'SGD',
      })
      .expect(201);
    const apo = await h.user([
      { role: 'AP_ACCOUNTANT', scopeType: 'legal_entity', scopeId: o.legalEntities.sg },
    ]);
    const s = await supplier(h, 'USD', { requester: fc.id, verifier: fc2.id });
    const inv = await h
      .http()
      .post(api('/supplier-invoices'))
      .set(apo.auth)
      .send({
        legalEntityId: o.legalEntities.sg,
        supplierId: s.id,
        supplierInvoiceNo: uniq('I'),
        invoiceType: 'freight',
        invoiceDate: '2026-03-05',
        dueDate: '2026-03-20',
        lines: [{ description: 'Ocean freight', qty: '1', unitPrice: '800' }],
      })
      .expect(201);
    await h
      .http()
      .post(api(`/supplier-invoices/${inv.body.id}/approve`))
      .set(fc.auth)
      .expect(200);
    const run = await h
      .http()
      .post(api('/payment-runs'))
      .set(apo.auth)
      .send({
        legalEntityId: o.legalEntities.sg,
        bankAccountId: bank.body.id,
        runDate: '2026-03-25',
        dueBy: '2026-03-25',
      })
      .expect(201);
    await h
      .http()
      .post(api(`/payment-runs/${run.body.id}/submit`))
      .set(apo.auth)
      .expect(200);
    await h
      .http()
      .post(api(`/payment-runs/${run.body.id}/approve`))
      .set(fc.auth)
      .send({})
      .expect(200);

    const periods = await h.db.query<{ id: string }>(
      `SELECT id FROM org.fiscal_period WHERE legal_entity_id = $1 AND start_date = '2026-03-01'`,
      [o.legalEntities.sg],
    );
    const march = periods[0]!.id;
    const q = `?legalEntityId=${o.legalEntities.sg}`;
    let cl = await h
      .http()
      .get(api(`/fiscal-periods/${march}/close-checklist${q}`))
      .set(fc.auth)
      .expect(200);
    expect(cl.body.ready).toBe(false);
    const failing = cl.body.checks
      .filter((c: { status: string }) => c.status === 'fail')
      .map((c: { code: string }) => c.code);
    expect(failing).toEqual(['payment_runs_confirmed', 'fx_revaluation']); // the USD invoice is still open
    // Registered by POS: this entity has no unreconciled POS session. Settlements / payroll are still skipped.
    expect(cl.body.checks.find((c: { code: string }) => c.code === 'pos_sessions_reconciled').status).toBe(
      'pass',
    );

    await h
      .http()
      .post(api(`/fiscal-periods/${march}/soft-close`))
      .set(fc.auth)
      .send({ legalEntityId: o.legalEntities.sg })
      .expect(200);
    const blocked = await h
      .http()
      .post(api(`/fiscal-periods/${march}/close`))
      .set(fc.auth)
      .send({ legalEntityId: o.legalEntities.sg });
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe('FIN_CLOSE_CHECKLIST');

    // AP (Finance) may still post into the soft-closed period
    await h
      .http()
      .post(api(`/payment-runs/${run.body.id}/export-bank-file`))
      .set(apo.auth)
      .expect(200);
    await h
      .http()
      .post(api(`/payment-runs/${run.body.id}/confirm`))
      .set(apo.auth)
      .send({ paidOn: '2026-03-25', bankReference: 'TT-1', fxRates: { USD: '1.30' } })
      .expect(200);
    cl = await h
      .http()
      .get(api(`/fiscal-periods/${march}/close-checklist${q}`))
      .set(fc.auth)
      .expect(200);
    expect(cl.body.ready).toBe(true);
    await h
      .http()
      .post(api(`/fiscal-periods/${march}/close`))
      .set(ap.auth)
      .send({ legalEntityId: o.legalEntities.sg })
      .expect(403);
    const closed = await h
      .http()
      .post(api(`/fiscal-periods/${march}/close`))
      .set(fc.auth)
      .send({ legalEntityId: o.legalEntities.sg })
      .expect(200);
    expect(closed.body.status).toBe('closed');
    const ev = await h.db.one(
      `SELECT payload FROM intg.outbox_event WHERE event_type = 'fin.period.closed' AND aggregate_id = $1`,
      [march],
    );
    expect(ev).toBeDefined();
    const late = await h
      .http()
      .post(api('/supplier-invoices'))
      .set(apo.auth)
      .send({
        legalEntityId: o.legalEntities.sg,
        supplierId: s.id,
        supplierInvoiceNo: uniq('I'),
        invoiceType: 'other',
        invoiceDate: '2026-03-28',
        lines: [{ description: 'x', qty: '1', unitPrice: '5' }],
      })
      .expect(201);
    const refused = await h
      .http()
      .post(api(`/supplier-invoices/${late.body.id}/approve`))
      .set(fc.auth);
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('PERIOD_CLOSED');
    expect((await tb(o.legalEntities.sg, '2026-03-31')).balanced).toBe(true);
  });
});
