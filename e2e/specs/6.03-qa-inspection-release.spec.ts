import { expect, test } from '@playwright/test';
import { appUrl } from '../env.js';
import { call, tokenFor } from '../support/api.js';
import { fx } from '../support/fixture.js';
import { field, signIn } from '../support/ui.js';

/**
 * Final inspection to release (spec §6.3 W3, second half; AC-11): the QC Manager has planned a final inspection on
 * an issued PO for the QC Inspector. The inspector captures it in ENZI Field on the phone (units inspected, no
 * defects, a photo) and submits; the API computes PASS from the sampling band. The QC Manager releases the lot in
 * the Back Office, which makes the quantity shippable (qa.lot.released).
 */
test('§6.3 QA: Field inspection capture (PASS) → Back Office release', async ({ page, browser }) => {
  const f = fx();
  const { inspectionId, inspectionNo } = f.qa;
  const qcm = await tokenFor(f.users.qcm.email);
  const planned = await call('GET', `/admin/qa/inspections/${inspectionId}`, undefined, qcm);
  expect(planned.status).toBe('planned');

  await test.step('Field: the inspector opens the assigned inspection and starts it', async () => {
    await page.setViewportSize({ width: 412, height: 915 }); // a phone
    await page.goto(`${appUrl('field')}/inspections`);
    await signIn(page, f.users.insp.email);
    await page.getByRole('link', { name: new RegExp(inspectionNo) }).click();
    await expect(page.getByRole('heading', { name: inspectionNo })).toBeVisible();
    await page.getByRole('button', { name: 'Start inspection' }).click();
    await expect(page.getByRole('button', { name: 'Start inspection' })).toBeHidden();
  });

  await test.step('Field: units inspected, a photo, submit → PASS', async () => {
    await field(page, 'Units inspected').fill(String(planned.sampleSize));
    await expect(page.getByTestId('result-preview')).toContainText('PASS');
    const photo = await page.screenshot({
      type: 'jpeg',
      quality: 60,
      clip: { x: 0, y: 0, width: 64, height: 64 },
    });
    await page
      .getByTestId(`photo-input-qa:${inspectionId}`)
      .setInputFiles({ name: 'carton-marks.jpg', mimeType: 'image/jpeg', buffer: photo });
    await expect(page.getByText('1 attached.', { exact: false })).toBeVisible();
    await expect(page.getByText('carton-marks.jpg')).toBeVisible();
    await page.getByRole('button', { name: 'Submit inspection' }).click();
    await expect(page.getByTestId('result')).toHaveText('PASS');
  });

  await test.step('Back Office: the QC Manager releases the lot', async () => {
    const ctx = await browser.newContext();
    const bo = await ctx.newPage();
    await bo.goto(`${appUrl('backoffice')}/quality/inspections/${inspectionId}`);
    await signIn(bo, f.users.qcm.email);
    await expect(bo.getByRole('heading', { name: `Inspection ${inspectionNo}` })).toBeVisible();
    await bo.getByRole('button', { name: 'Release', exact: true }).click();
    await bo.getByRole('dialog').getByRole('button', { name: 'Release' }).click();
    await expect(bo.getByRole('button', { name: 'Release', exact: true })).toBeHidden();
    await ctx.close();

    const done = await call('GET', `/admin/qa/inspections/${inspectionId}`, undefined, qcm);
    expect(done.result).toBe('pass');
    expect(done.releasedAt).toBeTruthy();
    expect(done.lots.reduce((s: number, l: { releasedQty: number }) => s + l.releasedQty, 0)).toBe(100);
  });
});
