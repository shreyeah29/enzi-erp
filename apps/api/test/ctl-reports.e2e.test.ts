import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DashboardService, ReportPackService } from '../src/modules/ctl/index.js';
import { RequestContext } from '../src/platform/context/request-context.js';
import { FilesService } from '../src/platform/doc/files.service.js';
import { Scheduler } from '../src/platform/jobs/scheduler.js';
import { MessagingService } from '../src/platform/msg/messaging.service.js';
import { ctlApi, type CtlWorld, ctlWorld, nextMonday0700Ist } from './support/ctl.js';
import { Harness } from './support/harness.js';

const h = new Harness();
let w: CtlWorld;
type U = Awaited<ReturnType<Harness['user']>>;
let founder: U;
let leader: U;
let itAdmin: U;
let hoInv: U;
let sourcing: U;
let staff: U;
const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const asSystem = <T>(fn: () => Promise<T>) => RequestContext.asSystem(fn);

beforeAll(async () => {
  await h.start();
  w = await ctlWorld(h);
  founder = w.pos.founder;
  itAdmin = w.pos.it;
  leader = await h.user([{ role: 'LEADERSHIP_VIEWER' }]);
  hoInv = await h.user([{ role: 'HO_INVENTORY_CONTROLLER' }]);
  sourcing = await h.user([{ role: 'SOURCING_MANAGER', scopeType: 'legal_entity', scopeId: w.le }]);
  staff = w.pos.staff;
}, 180_000);
afterAll(() => h.stop());

const morning = (u: U, q: Record<string, string> = {}) =>
  h.http().get(ctlApi('/dashboard/morning')).query(q).set(u.auth);

describe('AC-44 morning dashboard', () => {
  it('AC-44 shows the five numbers for a business date and legal entity, from the module data', async () => {
    const t0 = Date.now();
    const r = await morning(founder, { date: today(), legalEntityId: w.le, live: 'true' });
    const ms = Date.now() - t0;
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(ms).toBeLessThan(3000); // §16 performance: morning dashboard < 3 s
    const t = r.body.tiles;
    expect(Object.keys(t).sort()).toEqual([
      'latePos',
      'ordersNotShipped',
      'returnsRate',
      'salesByChannel',
      'stockOuts',
    ]);
    expect(r.body.source).toBe('live');

    // 1. Sales by channel (net of GST; online at dispatch)
    const e = w.expected;
    expect(t.salesByChannel.store.netSales).toBe(e.storeNet);
    expect(t.salesByChannel.store.byLocation).toEqual([
      expect.objectContaining({ locationId: w.pos.org.locations.mum, netSales: e.storeNet, units: 2 }),
    ]);
    expect(t.salesByChannel.online).toEqual({ netSales: e.onlineNet, units: 1 });
    expect(t.salesByChannel.value).toBe((Number(e.storeNet) + Number(e.onlineNet)).toFixed(2));
    expect(t.salesByChannel.monthToDate.total).toBe(t.salesByChannel.value);
    expect(t.salesByChannel.comparison).toEqual({ date: expect.any(String), value: '0.00' });
    expect(t.salesByChannel.kpi).toMatchObject({ code: 'SALES_BY_CHANNEL', view: 'rpt.ctl_sales_line_v' });

    // 2. Stock-outs: two at Delhi (norm, no stock) and one online (warehouse stock fully reserved)
    expect(t.stockOuts.value).toBe(e.storeOuts.del + e.storeOuts.mum + e.onlineOuts);
    expect(t.stockOuts.store.byLocation).toEqual([
      expect.objectContaining({ locationId: w.pos.org.locations.del, count: 2 }),
    ]);
    expect(t.stockOuts.online).toEqual({ count: 1 });

    // 3. Orders not shipped, by age since payment
    expect(t.ordersNotShipped.value).toBe(3);
    expect(t.ordersNotShipped.buckets.map((b: { count: number }) => b.count)).toEqual(e.orders);

    // 4. Late POs by supplier
    expect(t.latePos.value).toBe(e.latePos);
    expect(t.latePos.bySupplier).toHaveLength(e.lateSuppliers);
    expect(t.latePos.bySupplier.every((s: { poCount: number }) => s.poCount === 1)).toBe(true);

    // 5. Returns rate, rolling window, per channel
    expect(t.returnsRate.byChannel.store).toEqual({ unitsSold: 2, unitsReturned: 0, ratePct: '0.00' });
    expect(t.returnsRate.byChannel.online).toEqual({ unitsSold: 1, unitsReturned: 1, ratePct: '100.00' });
    expect(t.returnsRate.value).toBe('33.33');
    expect(r.body.myExceptions).toEqual({ open: expect.any(Number), overdue: expect.any(Number) });
  });

  it('AC-44 is filtered by role and scope (§11.3): store viewers see their store tiles only', async () => {
    const mumMgr = w.pos.manager; // STORE_MANAGER at Mumbai
    const r = await morning(mumMgr, { date: today() });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.storeOnly).toBe(true);
    expect(r.body.tiles.ordersNotShipped).toBeNull();
    expect(r.body.tiles.latePos).toBeNull();
    expect(r.body.tiles.salesByChannel.online).toBeNull();
    expect(r.body.tiles.salesByChannel.store.netSales).toBe(w.expected.storeNet);
    expect(r.body.tiles.stockOuts).toMatchObject({ value: 0, online: null });
    expect(r.body.tiles.returnsRate.byChannel.online).toBeNull();

    const delMgr = await h.user([
      { role: 'STORE_MANAGER', scopeType: 'location', scopeId: w.pos.org.locations.del },
    ]);
    const d = await morning(delMgr, { date: today() }).expect(200);
    expect(d.body.tiles.stockOuts.value).toBe(2);
    expect(d.body.tiles.salesByChannel.store.netSales).toBe('0.00');
    // a store user cannot look at another store
    await morning(delMgr, { date: today(), locationId: w.pos.org.locations.mum }).expect(403);

    // no dashboard permission: designers; the HO inventory controller gets the stock pack only (§11.3)
    await morning(await h.user([{ role: 'DESIGNER' }])).expect(403);
    await morning(hoInv).expect(403);
    // entity-scoped viewers only see their entity
    const sgAp = await h.user([
      { role: 'AP_ACCOUNTANT', scopeType: 'legal_entity', scopeId: w.pos.org.legalEntities.sg },
    ]);
    await morning(sgAp, { legalEntityId: w.le }).expect(403);
    const own = await morning(sgAp, { date: today() }).expect(200);
    expect(own.body.tiles.salesByChannel.value).toBe('0.00');
  });

  it('AC-44 keeps a 06:30 snapshot; the dashboard serves it unless live is asked for', async () => {
    expect(h.app.get(Scheduler).list()).toEqual(
      expect.arrayContaining(['ctl.morning_snapshot', 'ctl.report_packs']),
    );
    await asSystem(() => h.app.get(DashboardService).snapshot(today(), [w.le]));
    const r = await morning(leader, { date: today(), legalEntityId: w.le }).expect(200);
    expect(r.body.source).toBe('snapshot');
    expect(r.body.takenAt).toEqual(expect.any(String));
    expect(r.body.tiles.ordersNotShipped.value).toBe(3);
    const live = await morning(leader, { date: today(), legalEntityId: w.le, live: 'true' }).expect(200);
    expect(live.body.source).toBe('live');
  });
});

describe('AC-44 scheduled report packs', () => {
  const runs = (u: U, q: Record<string, string> = {}) =>
    h.http().get(ctlApi('/report-runs')).query(q).set(u.auth);
  const run = (u: U, id: string) =>
    h
      .http()
      .get(ctlApi(`/report-runs/${id}`))
      .set(u.auth);

  it('AC-44 seeds the four packs with the §7.9 times and OD-49 recipients', async () => {
    const r = await h.http().get(ctlApi('/report-schedules')).set(itAdmin.auth).expect(200);
    const seeded = Object.fromEntries(
      r.body
        .filter((s: { createdBy: string | null }) => s.createdBy === null)
        .map((s: { reportCode: string }) => [s.reportCode, s]),
    );
    expect(seeded.DAILY_SALES).toMatchObject({
      trigger: 'cron',
      cron: '0 7 * * *',
      timezone: 'Asia/Kolkata',
    });
    expect(seeded.WEEKLY_STOCK_HEALTH).toMatchObject({ cron: '0 7 * * 1' });
    expect(seeded.WEEKLY_SUPPLIER_PERF).toMatchObject({ cron: '0 7 * * 1' });
    expect(seeded.MONTHLY_PNL_PACK).toMatchObject({ trigger: 'period_soft_close', cron: null });
    for (const s of Object.values(seeded) as { recipientRoleCodes: string[] }[])
      expect(s.recipientRoleCodes).toEqual(expect.arrayContaining(['FOUNDER', 'LEADERSHIP_VIEWER']));
    expect(seeded.WEEKLY_SUPPLIER_PERF.recipientRoleCodes).toContain('SOURCING_MANAGER');
    expect(seeded.WEEKLY_STOCK_HEALTH.recipientRoleCodes).toContain('HO_INVENTORY_CONTROLLER');
    // schedules are IT Admin's (§11.3 "M (schedules)")
    await h.http().get(ctlApi('/report-schedules')).set(founder.auth).expect(403);
    const bad = await h
      .http()
      .post(ctlApi('/report-schedules'))
      .set(itAdmin.auth)
      .send({ reportCode: 'DAILY_SALES', name: 'x', cron: '0 25 * * *' });
    expect(bad.body.code).toBe('CTL_CRON_INVALID');
  });

  it('AC-44 the scheduled job produces each pack at its slot, renders the files and e-mails the recipients', async () => {
    const mk = async (reportCode: string, cron: string, extra: string[]) => {
      const r = await h
        .http()
        .post(ctlApi('/report-schedules'))
        .set(itAdmin.auth)
        .send({
          reportCode,
          name: `Test ${reportCode}`,
          cron,
          legalEntityId: w.le,
          recipients: [founder.id, leader.id, staff.id, ...extra],
        });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.id as string;
    };
    const daily = await mk('DAILY_SALES', '0 7 * * *', []);
    const stock = await mk('WEEKLY_STOCK_HEALTH', '0 7 * * 1', [hoInv.id]);
    const supp = await mk('WEEKLY_SUPPLIER_PERF', '0 7 * * 1', [sourcing.id]);
    const ids = [daily, stock, supp];
    const packs = h.app.get(ReportPackService);

    // Monday 07:02 IST: all three are due (daily 07:00 and the Monday 07:00 weekly slot)
    const monday = nextMonday0700Ist(2);
    const first = await asSystem(() => packs.runDue(monday, { scheduleIds: ids }));
    expect(first.map((x) => [x.reportCode, x.status]).sort()).toEqual([
      ['DAILY_SALES', 'completed'],
      ['WEEKLY_STOCK_HEALTH', 'completed'],
      ['WEEKLY_SUPPLIER_PERF', 'completed'],
    ]);
    const slot = new Date(monday.getTime() - 2 * 60_000).toISOString();
    expect(first.every((x) => x.slot === slot)).toBe(true);
    // the job is idempotent per slot
    expect(await asSystem(() => packs.runDue(monday, { scheduleIds: ids }))).toEqual([]);
    // Tuesday 07:01: only the daily pack is due again
    const tuesday = await asSystem(() =>
      packs.runDue(new Date(monday.getTime() + 86400_000 - 60_000), { scheduleIds: ids }),
    );
    expect(tuesday.map((x) => x.reportCode)).toEqual(['DAILY_SALES']);
    // before 07:00 nothing is due
    expect(
      await asSystem(() =>
        packs.runDue(new Date(monday.getTime() + 2 * 86400_000 - 10 * 60_000), { scheduleIds: ids }),
      ),
    ).toEqual([]);

    const files = h.app.get(FilesService);
    for (const x of first) {
      const detail = await run(founder, x.runId!).expect(200);
      expect(detail.body).toMatchObject({ status: 'completed', trigger: 'schedule', legalEntityId: w.le });
      expect(detail.body.fileIds).toHaveLength(2);
      // the rendered HTML and CSV are stored
      const objs = await h.db.query<{ storage_key: string; mime_type: string; status: string }>(
        `SELECT storage_key, mime_type, status FROM doc.file_object WHERE id = ANY($1::uuid[]) ORDER BY mime_type`,
        [detail.body.fileIds],
      );
      expect(objs.map((o) => [o.mime_type, o.status])).toEqual([
        ['text/csv', 'stored'],
        ['text/html', 'stored'],
      ]);
      const html = (await files.storage.get(objs[1]!.storage_key)).toString('utf8');
      expect(html).toContain(detail.body.summary.title);
      expect(html).toContain('<table>');
      // delivered: founder, leadership and the pack's role; store staff hold no pack permission
      const by = Object.fromEntries(
        detail.body.deliveries.map((d: { userId: string; status: string }) => [d.userId, d]),
      );
      expect(by[founder.id].status).toBe('queued');
      expect(by[leader.id].status).toBe('queued');
      expect(by[staff.id].status).toBe('skipped_no_permission');
      if (x.reportCode === 'WEEKLY_STOCK_HEALTH') expect(by[hoInv.id].status).toBe('queued');
      if (x.reportCode === 'WEEKLY_SUPPLIER_PERF') expect(by[sourcing.id].status).toBe('queued');
      // the e-mail goes out through the messaging service
      const msgIds = detail.body.deliveries
        .filter((d: { messageId: string | null }) => d.messageId)
        .map((d: { messageId: string }) => d.messageId);
      await h.app.get(MessagingService).dispatchQueued(100, msgIds);
      const msgs = await h.db.query<{ status: string; recipient: string; rendered_subject: string }>(
        `SELECT status, recipient, rendered_subject FROM msg.message WHERE id = ANY($1::uuid[])`,
        [msgIds],
      );
      expect(msgs.every((m) => m.status === 'sent')).toBe(true);
      expect(msgs.map((m) => m.recipient)).toContain(founder.email);
      expect(msgs[0]!.rendered_subject).toContain(detail.body.summary.title);
      const after = await run(founder, x.runId!).expect(200);
      expect(
        after.body.deliveries
          .filter((d: { status: string }) => d.status === 'queued')
          .every((d: { messageStatus: string }) => d.messageStatus === 'sent'),
      ).toBe(true);
    }

    // delivery log visibility follows §11.3: the HO inventory controller sees the stock pack only
    const mine = await runs(hoInv, { limit: '200' }).expect(200);
    expect(new Set(mine.body.map((r: { reportCode: string }) => r.reportCode))).toEqual(
      new Set(['WEEKLY_STOCK_HEALTH']),
    );
    await run(hoInv, first.find((x) => x.reportCode === 'DAILY_SALES')!.runId!).expect(403);
    // files: export permission (Founder V E); leadership views but does not export
    const dl = await h
      .http()
      .get(ctlApi(`/report-runs/${first[0]!.runId}/files`))
      .set(founder.auth)
      .expect(200);
    expect(dl.body).toHaveLength(2);
    expect(dl.body[0].url).toContain('/files/blob');
    await h
      .http()
      .get(ctlApi(`/report-runs/${first[0]!.runId}/files`))
      .set(leader.auth)
      .expect(403);
  });

  it('AC-44 run now and re-send; the daily pack carries the day’s sales', async () => {
    const r = await h
      .http()
      .post(ctlApi('/report-runs'))
      .set(founder.auth)
      .send({ reportCode: 'DAILY_SALES', legalEntityId: w.le, parameters: { businessDate: today() } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ status: 'completed', trigger: 'manual' });
    expect(r.body.summary.totalNetSales).toBe(
      (Number(w.expected.storeNet) + Number(w.expected.onlineNet)).toFixed(2),
    );
    expect(r.body.summary.storeNetSales).toBe(w.expected.storeNet);
    // ad hoc runs go to the caller
    expect(r.body.deliveries.map((d: { userId: string }) => d.userId)).toEqual([founder.id]);
    // leadership cannot run packs; IT admin can
    await h
      .http()
      .post(ctlApi('/report-runs'))
      .set(leader.auth)
      .send({ reportCode: 'DAILY_SALES' })
      .expect(403);

    const re = await h
      .http()
      .post(ctlApi(`/report-runs/${r.body.id}/resend`))
      .set(founder.auth)
      .send({})
      .expect(200);
    expect(re.body.deliveries).toEqual([
      expect.objectContaining({ userId: founder.id, status: 'queued', attempt: 2 }),
    ]);
    const re2 = await h
      .http()
      .post(ctlApi(`/report-runs/${r.body.id}/resend`))
      .set(itAdmin.auth)
      .send({ userIds: [leader.id] })
      .expect(200);
    expect(re2.body.deliveries[0]).toMatchObject({ userId: leader.id, status: 'queued', attempt: 1 });
    const detail = await run(founder, r.body.id).expect(200);
    expect(detail.body.deliveries).toHaveLength(3);

    // P&L needs an entity
    const pnl = await h
      .http()
      .post(ctlApi('/report-runs'))
      .set(itAdmin.auth)
      .send({ reportCode: 'MONTHLY_PNL_PACK' });
    expect(pnl.status).toBe(422);
    expect(pnl.body.code).toBe('CTL_PNL_ENTITY_REQUIRED');
  });

  it('AC-44 the monthly P&L pack is produced on period soft-close and sent to finance and leadership', async () => {
    const sched = await h
      .http()
      .post(ctlApi('/report-schedules'))
      .set(itAdmin.auth)
      .send({
        reportCode: 'MONTHLY_PNL_PACK',
        name: 'Test P&L',
        trigger: 'period_soft_close',
        legalEntityId: w.le,
        recipients: [founder.id, leader.id, w.pos.fc.id, staff.id],
      })
      .expect(201);
    const period = (await h.db.one<{ id: string; start_date: Date }>(
      `SELECT id, start_date FROM org.fiscal_period WHERE legal_entity_id = $1 AND start_date = '2026-04-01'`,
      [w.le],
    ))!;
    await h
      .http()
      .post(`/api/v1/admin/fiscal-periods/${period.id}/soft-close`)
      .set(w.pos.fc.auth)
      .send({ legalEntityId: w.le })
      .expect(200);
    await h.drainEvents();
    const list = await runs(w.pos.fc, { scheduleId: sched.body.id }).expect(200);
    expect(list.body).toHaveLength(1);
    const detail = await run(w.pos.fc, list.body[0].id).expect(200);
    expect(detail.body).toMatchObject({
      status: 'completed',
      trigger: 'event',
      slotKey: `period:${period.id}`,
      parameters: { from: '2026-04-01', to: '2026-04-30' },
    });
    expect(detail.body.summary).toMatchObject({ title: 'Monthly P&L pack', netProfit: expect.any(String) });
    const by = Object.fromEntries(
      detail.body.deliveries.map((d: { userId: string; status: string }) => [d.userId, d.status]),
    );
    expect(by).toEqual({
      [founder.id]: 'queued',
      [leader.id]: 'queued',
      [w.pos.fc.id]: 'queued',
      [staff.id]: 'skipped_no_permission',
    });
    // the seeded schedule (Founder + leadership + Finance Controller roles, OD-49) produced its own run too
    const seeded = await runs(w.pos.fc, { reportCode: 'MONTHLY_PNL_PACK', limit: '200' }).expect(200);
    expect(
      seeded.body.some(
        (r: { slotKey: string; scheduleId: string }) =>
          r.slotKey === `period:${period.id}` && r.scheduleId !== sched.body.id,
      ),
    ).toBe(true);
  });
});

describe('AC-44 KPI definitions (OD-39)', () => {
  it('AC-44 lists the five versioned definitions; a change is proposed and approved by another person', async () => {
    const list = await h.http().get(ctlApi('/kpis')).set(leader.auth).expect(200);
    expect(new Set(list.body.map((k: { code: string }) => k.code))).toEqual(
      new Set(['SALES_BY_CHANNEL', 'STOCK_OUTS', 'ORDERS_NOT_SHIPPED', 'LATE_POS', 'RETURNS_RATE']),
    );
    const active = list.body.find(
      (k: { code: string; status: string }) =>
        k.code === 'RETURNS_RATE' && ['default', 'approved'].includes(k.status),
    );
    const prop = await h
      .http()
      .patch(ctlApi('/kpis/RETURNS_RATE'))
      .set(itAdmin.auth)
      .send({
        definitionText: 'Units returned / units sold, rolling 7 days, per channel.',
        params: { windowDays: 7 },
      })
      .expect(200);
    expect(prop.body).toMatchObject({ version: active.version + 1, status: 'draft' });
    // only the Founder approves (OD-39), and never their own proposal
    await h
      .http()
      .post(ctlApi(`/kpis/RETURNS_RATE/versions/${prop.body.version}/approve`))
      .set(itAdmin.auth)
      .expect(403);
    const ok = await h
      .http()
      .post(ctlApi(`/kpis/RETURNS_RATE/versions/${prop.body.version}/approve`))
      .set(founder.auth)
      .expect(200);
    expect(ok.body).toMatchObject({ status: 'approved', approvedBy: founder.id });
    const d = await morning(founder, { date: today(), legalEntityId: w.le, live: 'true' }).expect(200);
    expect(d.body.tiles.returnsRate).toMatchObject({
      windowDays: 7,
      kpi: { version: prop.body.version, approved: true },
    });

    // restore the 30-day default for other runs; a Founder proposal needs another approver
    const back = await h
      .http()
      .patch(ctlApi('/kpis/RETURNS_RATE'))
      .set(founder.auth)
      .send({ definitionText: active.definitionText, params: { windowDays: 30 } })
      .expect(200);
    const self = await h
      .http()
      .post(ctlApi(`/kpis/RETURNS_RATE/versions/${back.body.version}/approve`))
      .set(founder.auth);
    expect(self.body.code).toBe('SOD_MAKER_CHECKER');
    const other = await h.user([{ role: 'FOUNDER' }]);
    await h
      .http()
      .post(ctlApi(`/kpis/RETURNS_RATE/versions/${back.body.version}/approve`))
      .set(other.auth)
      .expect(200);
    const versions = await h.http().get(ctlApi('/kpis/RETURNS_RATE')).set(leader.auth).expect(200);
    expect(
      versions.body.filter((v: { status: string }) => v.status !== 'retired' && v.status !== 'draft'),
    ).toHaveLength(1);
  });
});
