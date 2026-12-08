import { expect, test } from '@playwright/test';
import { appUrl } from '../env.js';
import { call, closeDb, sql, tokenFor } from '../support/api.js';
import { fx, sku } from '../support/fixture.js';
import { choose, field, signIn } from '../support/ui.js';

/**
 * Store replenishment transfer (spec §6.6 W6; AC-31): HO raises a warehouse → store transfer in the Back Office and
 * approves it; the warehouse picks and dispatches it (stock goes in transit). At the store, staff scan the cartons
 * on the handheld and submit the receipt: one unit is missing, so the difference is recorded and a stock_difference
 * exception is raised for HO.
 */
test.afterAll(closeDb);

test('§6.6 transfer: Back Office create → approve → pick → dispatch; store handheld receipt with a variance', async ({
  page,
  browser,
}) => {
  const f = fx();
  const m = sku(f.legging, 'M');
  const l = sku(f.legging, 'L');
  let transferNo = '';
  let transferId = '';

  await test.step('Back Office: create the warehouse → store transfer by scanning SKUs', async () => {
    await page.goto(`${appUrl('backoffice')}/inventory/transfers/new`);
    await signIn(page, f.users.transferOps.email);
    await expect(page.getByRole('heading', { name: 'New transfer' })).toBeVisible();
    await choose(page, 'From', f.warehouse.code);
    await choose(page, 'To', f.store.code);
    const barcode = field(page, 'Barcode');
    for (const code of [m.barcode, m.barcode, m.barcode, l.barcode, l.barcode]) {
      await barcode.fill(code);
      await barcode.press('Enter');
      await expect(barcode).toHaveValue('');
    }
    const lines = page.getByRole('table', { name: 'Transfer lines' });
    await expect(field(lines, `Quantity ${m.skuCode}`)).toHaveValue('3');
    await expect(field(lines, `Quantity ${l.skuCode}`)).toHaveValue('2');
    await page.getByRole('button', { name: 'Create draft transfer' }).click();
    await expect(page.getByRole('heading', { name: /^Transfer TRF-/ })).toBeVisible();
    transferNo = ((await page.getByRole('heading', { name: /^Transfer TRF-/ }).textContent()) ?? '').replace(
      'Transfer ',
      '',
    );
    transferId = new URL(page.url()).pathname.split('/').pop()!;
  });

  await test.step('Back Office: approve, pick and dispatch (stock goes in transit)', async () => {
    for (const action of ['Approve', 'Start picking', 'Dispatch']) {
      await page.getByRole('button', { name: action, exact: true }).click();
      await expect(page.getByRole('button', { name: action, exact: true })).toBeHidden();
    }
    const ops = await tokenFor(f.users.transferOps.email);
    await expect
      .poll(async () => (await call('GET', `/admin/inv/transfers/${transferId}`, undefined, ops)).status)
      .toBe('dispatched');
  });

  await test.step('Store handheld: scan the units received (one M short) and submit', async () => {
    const ctx = await browser.newContext({ viewport: { width: 412, height: 915 } });
    const hh = await ctx.newPage();
    await hh.goto(appUrl('store'));
    await signIn(hh, f.users.cashier.email);
    await hh.getByText('Handheld or tablet', { exact: true }).click();
    await choose(hh, 'Location', f.store.code);
    await hh.getByRole('button', { name: 'Save device set-up' }).click();
    await hh.getByRole('link', { name: 'Transfers' }).click();
    await hh.getByRole('button', { name: `Receive ${transferNo}` }).click();
    const scan = field(hh, 'Scan each unit');
    for (const code of [m.barcode, m.barcode, l.barcode, l.barcode]) {
      await scan.fill(code);
      await scan.press('Enter');
    }
    await expect(hh.getByText('4 unit(s) scanned')).toBeVisible();
    await hh.getByRole('button', { name: 'Submit receipt' }).click();
    const dialog = hh.getByRole('dialog');
    await expect(dialog).toContainText('1 line(s) differ from what was sent');
    await expect(dialog).toContainText(`${m.skuCode}: sent 3, scanned 2`);
    await dialog.getByRole('button', { name: 'Submit receipt' }).click();
    await expect(hh.getByRole('heading', { name: `Transfer ${transferNo} received` })).toBeVisible();
    await ctx.close();
  });

  await test.step('the difference is on the transfer and HO has a stock_difference exception', async () => {
    const ops = await tokenFor(f.users.transferOps.email);
    const t = await call('GET', `/admin/inv/transfers/${transferId}`, undefined, ops);
    expect(t.status).toBe('received_with_variance');
    const line = (t.lines as { skuId: string; qtyVariance: number }[]).find((x) => x.skuId === m.id);
    expect(line?.qtyVariance).toBe(-1);
    await expect
      .poll(async () =>
        (
          await sql<{ exception_type: string; status: string }>(
            `SELECT exception_type, status FROM ctl.exception WHERE source_type = 'inv.transfer_order' AND source_id = $1`,
            [transferId],
          )
        ).map((e) => `${e.exception_type}:${e.status}`),
      )
      .toEqual(['stock_difference:open']);
    // Back Office shows the variance on the transfer.
    await page.reload();
    await expect(page.getByText(/received with variance/i).first()).toBeVisible();
  });
});
