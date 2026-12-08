import { expect, type Page, test } from '@playwright/test';
import { appUrl } from '../env.js';
import { closeDb, sql } from '../support/api.js';
import { fx, sku } from '../support/fixture.js';
import { choose, field, signIn } from '../support/ui.js';

/**
 * ENZI Store golden path on one till (spec §6.7 retail sale, §6.10 store return, §6.13 session close; AC-29, AC-32):
 * enrol the till, open a session with a float, sell for cash, sell by card to a customer, return that item to store
 * credit, then close with a blind count that is short and give the reason.
 */
test.afterAll(closeDb);

async function scan(page: Page, barcode: string, skuCode: string) {
  const input = field(page, 'Scan or enter barcode');
  await input.fill(barcode);
  await input.press('Enter');
  await expect(page.getByRole('table', { name: 'Cart lines' }).getByText(skuCode)).toBeVisible();
}

async function complete(page: Page, button = 'COMPLETE') {
  await page.getByRole('button', { name: button, exact: true }).click();
  await expect(page.getByRole('heading', { name: /completed$/ })).toBeVisible();
}

test('§6.7 sale (cash, card) · §6.10 return to store credit · §6.13 blind close with a difference', async ({
  page,
}) => {
  const f = fx();
  const till = f.tills.flow;
  const m = sku(f.legging, 'M');
  const l = sku(f.legging, 'L');
  const phone = `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

  await test.step('sign in and set up the till (device token from IT)', async () => {
    await page.goto(appUrl('store'));
    await signIn(page, f.users.cashier.email);
    await expect(page.getByRole('heading', { name: 'Set up this device' })).toBeVisible();
    await choose(page, 'Register', till.registerCode);
    await field(page, 'Device token').fill(till.deviceToken);
    await page.getByRole('button', { name: 'Save device set-up' }).click();
    await expect(page.getByText('No open session')).toBeVisible();
  });

  await test.step('open the session with a ₹2,000 float', async () => {
    await page.getByRole('link', { name: 'Open session' }).click();
    await field(page, 'Opening float (₹)').fill('2000');
    await page.getByRole('button', { name: 'Open session' }).click();
    await expect(page.getByText('Opening float ₹2,000.00')).toBeVisible();
    await page.getByRole('link', { name: 'Go to Sell' }).click();
  });

  await test.step('cash sale: scan, take ₹2,000, change ₹950, complete', async () => {
    await scan(page, m.barcode, m.skuCode);
    await expect(page.getByText('Subtotal ₹1,050.00')).toBeVisible();
    await field(page, 'Cash tendered (₹)').fill('2000');
    await page.getByRole('button', { name: 'Take cash' }).click();
    await expect(page.getByText('Change due ₹950.00')).toBeVisible();
    await complete(page);
    await expect(field(page, 'Receipt')).toContainText('Total');
    await expect(field(page, 'Receipt')).toContainText('₹1,050.00');
    await page.getByRole('button', { name: 'New sale' }).click();
  });

  await test.step('card sale to a new customer: terminal approves, complete', async () => {
    await scan(page, l.barcode, l.skuCode);
    await field(page, 'Phone').fill(phone);
    await field(page, 'First name (new customers)').fill('Asha');
    await page.getByRole('button', { name: 'Attach customer' }).click();
    await expect(page.getByRole('button', { name: 'Attach customer' })).toBeHidden();
    await page.getByText('Card', { exact: true }).click();
    await expect(field(page, 'Card amount (₹)')).toHaveValue('1050.00');
    await page.getByRole('button', { name: 'Send to terminal' }).click();
    await field(page, 'Terminal reference').fill(`TXN-${f.tag}`);
    await field(page, 'Card last 4').fill('4242');
    await page.getByRole('button', { name: 'Approved' }).click();
    await expect(page.getByText('Fully tendered.')).toBeVisible();
    await complete(page);
    await expect(field(page, 'Receipt')).toContainText('****4242');
    await page.getByRole('button', { name: 'New sale' }).click();
  });

  await test.step('return the card sale by phone: resaleable, refund to store credit', async () => {
    await page.getByRole('link', { name: 'Returns' }).click();
    await page.getByText('Phone', { exact: true }).click();
    const find = field(page, 'Customer phone');
    await find.fill(phone);
    await find.press('Enter');
    await page.getByRole('button', { name: 'Start return' }).click();
    await choose(page, 'Reason', 'Size or fit');
    await choose(page, 'Inspection', 'Resaleable');
    await page.getByRole('button', { name: 'Add to return' }).click();
    await expect(page.getByRole('table', { name: 'Return and exchange lines' })).toContainText('(returned)');
    await expect(page.getByText('Refund to store credit')).toBeVisible();
    await complete(page, 'COMPLETE RETURN');
    await expect(field(page, 'Receipt')).toContainText('Refund to store credit');
    await expect(field(page, 'Receipt')).toContainText('₹1,050.00');
    await page.getByRole('button', { name: 'New return' }).click();

    // The refund is a store-credit balance on the customer (§6.10 step 4, AC-32), not cash.
    const balance = async () => {
      const [r] = await sql<{ balance: string }>(
        `SELECT a.balance::text FROM rtn.store_credit_account a
         WHERE a.customer_id = (SELECT customer_id FROM pos.sale
                                WHERE register_id = $1 AND sale_type = 'return' AND status = 'completed')`,
        [till.registerId],
      );
      return Number(r?.balance ?? 0);
    };
    await expect.poll(balance).toBe(1050);
  });

  await test.step('close: blind count ₹50 short in cash, reason given, session closed', async () => {
    await page.getByRole('link', { name: 'Session' }).click();
    await page.getByRole('button', { name: 'Close session' }).click();
    await page.getByRole('button', { name: 'Start close' }).click();
    await expect(page.getByRole('heading', { name: /^Blind count/ })).toBeVisible();
    // Expected amounts are not shown before the count is submitted (AC-29).
    await expect(page.getByText('₹3,050.00')).toBeHidden();
    await page.getByLabel('₹500 ×', { exact: true }).fill('6');
    await field(page, 'Card: terminal batch total (₹)').fill('1050');
    await expect(page.getByText('Cash counted: ₹3,000.00')).toBeVisible();
    await page.getByRole('button', { name: 'Submit count' }).click();

    const result = page.getByRole('table', { name: 'Expected and counted per tender' });
    const cash = result.getByRole('row').filter({ hasText: /^Cash/ });
    await expect(cash).toContainText('₹3,050.00'); // float 2,000 + cash sale 1,050
    await expect(cash).toContainText('-₹50.00');
    await expect(result.getByRole('row').filter({ hasText: /^Card/ })).toContainText('₹0.00');
    await expect(page.getByRole('button', { name: 'Close session' })).toBeDisabled();
    await choose(page, 'Reason for Cash difference', 'Cash short');
    await field(page, 'Note for Cash difference').fill('One ₹50 note missing from the drawer');
    await page.getByRole('button', { name: 'Close session' }).click();
    await expect(page.getByRole('heading', { name: 'Session closed' })).toBeVisible();
    await expect(field(page, 'Settlement slip')).toContainText('Total difference -₹50.00');
  });
});
