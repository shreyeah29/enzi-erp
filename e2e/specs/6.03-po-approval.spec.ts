import { expect, test } from '@playwright/test';
import { appUrl } from '../env.js';
import { call, tokenFor } from '../support/api.js';
import { fx, sku } from '../support/fixture.js';
import { choose, field, signIn } from '../support/ui.js';

/**
 * Purchase order to approval (spec §6.3 W2, first half; AC-07): the Sourcing Manager raises a finished-goods PO in
 * the Back Office with a colour × size matrix for a bulk-approved style and submits it; the Founder approves it in
 * the approvals inbox (maker-checker); the Sourcing Manager issues it to the supplier.
 */
function inDays(n: number): string {
  const d = new Date(Date.now() + 5.5 * 3600_000);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

test('§6.3 PO: create with a size matrix → submit → Founder approves → issue', async ({ page, browser }) => {
  const f = fx();
  const style = f.poStyle;
  const qty = { S: '120', M: '240', L: '120' } as const;
  let poId = '';

  await test.step('Sourcing Manager creates the draft PO', async () => {
    await page.goto(`${appUrl('backoffice')}/sourcing/purchase-orders/new`);
    await signIn(page, f.users.sm.email);
    await expect(page.getByRole('heading', { name: 'New purchase order' })).toBeVisible();
    await choose(page, 'Supplier', f.supplier.code);
    await choose(page, 'Ship to', f.warehouse.code);
    await field(page, 'Ex-factory date').fill(inDays(90));
    await field(page, 'Incoterm').fill('FOB');
    await choose(page, 'Add a style', style.styleCode);
    await expect(page.getByText(`${style.styleCode} · Pace Tee ${f.tag}`)).toBeVisible();
    await field(page, 'Unit price').fill('7.5');
    for (const [size, n] of Object.entries(qty))
      await page.getByRole('textbox', { name: sku(style, size).skuCode, exact: true }).fill(n);
    await expect(page.getByText(/480 units/)).toBeVisible();
    await page.getByRole('button', { name: 'Create draft PO' }).click();
    await expect(page.getByRole('heading', { name: /^PO / })).toBeVisible();
    poId = new URL(page.url()).pathname.split('/').pop()!;
    await expect(page.getByRole('table', { name: 'PO lines' })).toContainText(sku(style, 'M').skuCode);
  });

  let approvalUrl = '';
  await test.step('submit for approval', async () => {
    await page.getByRole('button', { name: 'Submit for approval' }).click();
    const link = page.getByRole('link', { name: 'Open the approval request' });
    await expect(link).toBeVisible();
    approvalUrl = new URL((await link.getAttribute('href'))!, appUrl('backoffice')).toString();
    // The requester cannot decide their own request (maker-checker, §11.1).
    await link.click();
    await expect(page.getByRole('button', { name: 'Approve' })).toBeHidden();
  });

  await test.step('the Founder approves in the approvals inbox', async () => {
    const ctx = await browser.newContext();
    const founder = await ctx.newPage();
    await founder.goto(approvalUrl);
    await signIn(founder, f.users.founder.email);
    await field(founder, 'Comment').fill('Approved for SS27 bulk.');
    await founder.getByRole('button', { name: 'Approve' }).click();
    await expect(founder.getByText(/Approved at step 1/)).toBeVisible();
    await ctx.close();
  });

  await test.step('Sourcing Manager issues the approved PO to the supplier', async () => {
    await page.goto(`${appUrl('backoffice')}/sourcing/purchase-orders/${poId}`);
    await page.getByRole('button', { name: 'Issue to supplier' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Issue' }).click();
    const sm = await tokenFor(f.users.sm.email);
    await expect
      .poll(async () => (await call('GET', `/admin/src/purchase-orders/${poId}`, undefined, sm)).status)
      .toBe('issued');
    const po = await call('GET', `/admin/src/purchase-orders/${poId}`, undefined, sm);
    expect(po.lines.map((l: { qtyOrdered: string }) => Number(l.qtyOrdered)).sort()).toEqual([120, 120, 240]);
    await expect(page.getByRole('button', { name: 'Issue to supplier' })).toBeHidden();
  });
});
