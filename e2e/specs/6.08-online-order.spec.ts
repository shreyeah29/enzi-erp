import { expect, test } from '@playwright/test';
import { appUrl } from '../env.js';
import { call, closeDb, courierEvent, gatewayCapture, otpFor, sql, tokenFor } from '../support/api.js';
import { fx, sku } from '../support/fixture.js';
import { field, signIn } from '../support/ui.js';

/**
 * Online order (spec §6.8 W8; AC-34, AC-35, AC-39): a guest browses the storefront, checks out with phone + OTP and
 * pays at the sandbox gateway; the capture reserves the stock and releases a pick list. The warehouse picks and
 * packs on the handheld and OMS books the courier (API: those screens are the handheld app and the courier
 * integration), then the Back Office dispatches the parcel and the courier delivers it; the customer follows it on
 * the storefront.
 */
test.afterAll(closeDb);

test('§6.8 browse → guest checkout with OTP → sandbox payment → Back Office dispatch → delivered', async ({
  page,
  browser,
}) => {
  const f = fx();
  const m = sku(f.legging, 'M');
  const mobile = `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  let orderNo = '';

  await test.step('browse: category listing → product → size M → bag', async () => {
    await page.goto(`${appUrl('storefront')}/shop/${f.category.code.toLowerCase()}`);
    await page
      .getByRole('link', { name: new RegExp(`Studio Legging ${f.tag}`) })
      .first()
      .click();
    await expect(page.getByRole('heading', { level: 1, name: `Studio Legging ${f.tag}` })).toBeVisible();
    await page.getByRole('button', { name: 'M', exact: true }).click();
    await page.getByRole('button', { name: 'Add to bag' }).click();
    await page.getByRole('link', { name: 'View bag' }).click();
    await expect(page.getByRole('heading', { name: 'Your bag' })).toBeVisible();
    await expect(page.getByRole('link', { name: f.legging.styleCode })).toBeVisible();
    await expect(page.getByText('Size M')).toBeVisible();
    await page.getByRole('link', { name: 'Checkout' }).click();
  });

  await test.step('guest checkout: phone + OTP, address, UPI (prepaid only)', async () => {
    await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible();
    await field(page, 'Mobile number').fill(mobile);
    await page.getByRole('button', { name: 'Send code' }).click();
    await field(page, 'Verification code').fill(await otpFor(`+91${mobile}`));
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText(`Mobile ${mobile} ready to verify.`)).toBeVisible();
    await field(page, 'First name').fill('Asha');
    await field(page, 'Full name').fill('Asha Rao');
    await field(page, 'Address line 1').fill('12 Linking Road');
    await field(page, 'City').fill('Mumbai');
    await field(page, 'Pin code').fill('400050');
    await page.getByRole('combobox', { name: /^State/ }).selectOption('27');
    // No cash on delivery (AC-39).
    const methods = page.getByRole('radiogroup', { name: 'Payment method' });
    await expect(methods.getByRole('radio')).not.toHaveCount(0);
    await expect(methods).not.toContainText(/cash/i);
    await methods.getByRole('radio', { name: 'UPI' }).check();
    await page.getByRole('checkbox', { name: /I agree to the terms/ }).check();
    await page.getByRole('button', { name: 'Place order and pay' }).click();
    await expect(page.getByRole('heading', { name: 'Waiting for payment confirmation' })).toBeVisible();
    orderNo = decodeURIComponent(new URL(page.url()).pathname.split('/').pop()!);
    expect(orderNo).toBeTruthy();
  });

  await test.step('the sandbox gateway captures the payment; the order is confirmed', async () => {
    await gatewayCapture(orderNo);
    await page.getByRole('button', { name: 'Check payment status' }).click();
    await expect(page.getByRole('heading', { name: 'Your order is confirmed' })).toBeVisible();
  });

  // Warehouse work on the handheld and the courier booking (no Back Office screen): through the API.
  const ecom = await tokenFor(f.users.ecom.email);
  const op = await tokenFor(f.users.whOp.email);
  const sup = await tokenFor(f.users.whSup.email);
  const [order] = await sql<{ id: string }>(`SELECT id FROM om.online_order WHERE order_no = $1`, [orderNo]);
  const orderId = order!.id;
  let packageId = '';
  let awb = '';
  await test.step('warehouse picks and packs; OMS books the courier', async () => {
    let ful: { id: string; pickListId: string | null } | undefined;
    await expect
      .poll(async () => {
        const o = await call('GET', `/admin/oms/orders/${orderId}`, undefined, ecom);
        ful = o.fulfilments?.[0];
        return ful?.pickListId ?? null;
      })
      .not.toBeNull();
    const pl = await call('GET', `/admin/wms/pick-lists/${ful!.pickListId}`, undefined, sup);
    for (const t of pl.tasks as { id: string; binCode: string; qtyToPick: number; status: string }[])
      if (t.status === 'open')
        await call(
          'POST',
          `/store/wms/pick-lists/${ful!.pickListId}/tasks/${t.id}/confirm`,
          { binCode: t.binCode, barcode: m.barcode, qty: t.qtyToPick },
          op,
        );
    const pkg = await call(
      'POST',
      '/admin/wms/packages',
      {
        pickListId: ful!.pickListId,
        fulfilmentId: ful!.id,
        weightKg: '0.4',
        lines: [{ skuId: m.id, qty: 1 }],
      },
      op,
    );
    packageId = pkg.id as string;
    awb = (await call('POST', `/admin/oms/fulfilments/${ful!.id}/book-courier`, undefined, ecom)).awbNo;
  });

  await test.step('Back Office: the warehouse supervisor dispatches the parcel', async () => {
    const ctx = await browser.newContext();
    const bo = await ctx.newPage();
    await bo.goto(`${appUrl('backoffice')}/warehouse/packages/${packageId}`);
    await signIn(bo, f.users.whSup.email);
    await expect(bo.getByRole('heading', { name: /^Package / })).toBeVisible();
    await expect(bo.getByText(awb)).toBeVisible();
    await bo.getByRole('button', { name: 'Dispatch' }).click();
    await expect(bo.getByRole('button', { name: 'Dispatch' })).toBeHidden();
    await expect
      .poll(async () => (await call('GET', `/admin/wms/packages/${packageId}`, undefined, sup)).status)
      .toBe('dispatched');
    await ctx.close();
  });

  await test.step('the courier delivers; the customer sees it on the storefront', async () => {
    await expect
      .poll(async () => (await call('GET', `/admin/oms/orders/${orderId}`, undefined, ecom)).status)
      .toBe('shipped');
    await courierEvent(awb, 'delivered');
    await expect
      .poll(async () => (await call('GET', `/admin/oms/orders/${orderId}`, undefined, ecom)).status)
      .toBe('delivered');
    await page.getByRole('link', { name: 'Manage this order' }).click();
    await expect(page.getByRole('heading', { name: `Order ${orderNo}` })).toBeVisible();
    await expect(page.locator('.section-head .status')).toHaveText('Delivered');
    await expect(page.getByText(`AWB ${awb}`)).toBeVisible();
  });
});
