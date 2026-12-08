import { expect, test } from '@playwright/test';
import { appUrl } from '../env.js';
import { fx, sku } from '../support/fixture.js';
import { choose, expectAccessible, field, signIn } from '../support/ui.js';

/**
 * Accessibility of the POS (spec §15 "Accessibility": WCAG 2.1 AA, axe, on POS and storefront). The main till
 * screens are checked in the states a cashier sees them; serious and critical violations fail the run.
 * Uses its own register, so it never touches the golden-flow till.
 */
test('a11y: ENZI Store till screens (sign-in, device set-up, session, sell, tenders, returns, stock)', async ({
  page,
}) => {
  const f = fx();
  const till = f.tills.a11y;
  const m = sku(f.legging, 'M');

  await page.goto(appUrl('store'));
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await expectAccessible(page, 'Store sign-in');

  await signIn(page, f.users.cashierA11y.email);
  await expect(page.getByRole('heading', { name: 'Set up this device' })).toBeVisible();
  await expectAccessible(page, 'Store device set-up');
  await choose(page, 'Register', till.registerCode);
  await field(page, 'Device token').fill(till.deviceToken);
  await page.getByRole('button', { name: 'Save device set-up' }).click();

  await expect(page.getByText('No open session')).toBeVisible();
  await expectAccessible(page, 'Sell without a session');

  await page.getByRole('link', { name: 'Open session' }).click();
  await expect(field(page, 'Opening float (₹)')).toBeVisible();
  await expectAccessible(page, 'Session: open');
  await field(page, 'Opening float (₹)').fill('1000');
  await page.getByRole('button', { name: 'Open session' }).click();
  await expect(page.getByRole('link', { name: 'Go to Sell' })).toBeVisible();
  await expectAccessible(page, 'Session: open session');

  await page.getByRole('link', { name: 'Go to Sell' }).click();
  await expect(page.getByText('Scan the first item to start a sale.')).toBeVisible();
  await expectAccessible(page, 'Sell: empty cart');

  const scan = field(page, 'Scan or enter barcode');
  await scan.fill(m.barcode);
  await scan.press('Enter');
  await expect(page.getByRole('table', { name: 'Cart lines' })).toContainText(m.skuCode);
  await expectAccessible(page, 'Sell: cart with cash tender');
  await page.getByText('Card', { exact: true }).click();
  await page.getByRole('button', { name: 'Send to terminal' }).click();
  await expect(field(page, 'Terminal reference')).toBeVisible();
  await expectAccessible(page, 'Sell: card payment waiting for the terminal');

  await page.getByRole('button', { name: `Group stock for ${m.skuCode}` }).click();
  await expect(page.getByRole('dialog', { name: 'Group stock' })).toBeVisible();
  await expectAccessible(page, 'Sell: group stock enquiry');
  await page.keyboard.press('Escape');

  await page.getByRole('link', { name: 'Returns' }).click();
  await expect(page.getByRole('heading', { name: 'Returns and exchanges' })).toBeVisible();
  await expectAccessible(page, 'Returns: find the sale');

  await page.getByRole('link', { name: 'Session' }).click();
  await page.getByRole('button', { name: 'Close session' }).click();
  await expect(page.getByRole('button', { name: 'Start close' })).toBeVisible();
  await expectAccessible(page, 'Session: confirm close');
});
