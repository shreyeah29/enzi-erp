import { expect, test } from '@playwright/test';
import { appUrl } from '../env.js';
import { fx } from '../support/fixture.js';
import { expectAccessible, field } from '../support/ui.js';

/**
 * Accessibility of the storefront (spec §15 "Accessibility": WCAG 2.1 AA, axe, on POS and storefront): home,
 * category listing, product, bag, checkout (with the OTP step) and account sign-in. Serious and critical
 * violations fail the run.
 */
test('a11y: storefront pages (home, listing, product, bag, checkout, account)', async ({ page }) => {
  const f = fx();
  const base = appUrl('storefront');

  await page.goto(base);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expectAccessible(page, 'Home');

  await page.goto(`${base}/shop/${f.category.code.toLowerCase()}`);
  const product = page.getByRole('link', { name: new RegExp(`Studio Legging ${f.tag}`) }).first();
  await expect(product).toBeVisible();
  await expectAccessible(page, 'Category listing');

  await product.click();
  await expect(page.getByRole('heading', { level: 1, name: `Studio Legging ${f.tag}` })).toBeVisible();
  await expectAccessible(page, 'Product');
  await page.getByRole('button', { name: 'S', exact: true }).click();
  await page.getByRole('button', { name: 'Add to bag' }).click();
  await expect(page.getByRole('status')).toContainText('Added to your bag');
  await expectAccessible(page, 'Product: added to bag');

  await page.getByRole('link', { name: 'View bag' }).click();
  await expect(page.getByRole('heading', { name: 'Your bag' })).toBeVisible();
  await expectAccessible(page, 'Bag');

  await page.getByRole('link', { name: 'Checkout' }).click();
  await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible();
  await expectAccessible(page, 'Checkout');
  await field(page, 'Mobile number').fill(`9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(field(page, 'Verification code')).toBeVisible();
  await expectAccessible(page, 'Checkout: OTP step');

  await page.goto(`${base}/account`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expectAccessible(page, 'Account sign-in');
});
