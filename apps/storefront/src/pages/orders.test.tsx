import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { line, mockApi, order, renderApp, signInAs, size, style } from '../test/utils.js';

const confirmed = line({ lineNo: 1, status: 'confirmed' });
const packed = line({ lineNo: 2, status: 'packed', skuCode: 'ENZ-M-TEE-014-BLK-L' });
const shipped = line({ lineNo: 3, status: 'shipped', skuCode: 'ENZ-M-TEE-014-BLK-S' });

describe('my orders: cancel and size change until packed (AC-36 UI)', () => {
  it('offers cancel and change size on a confirmed line, and hides both once a line is packed or shipped', async () => {
    signInAs();
    const api = mockApi({ 'GET /me/orders/ENZ-00000001': order([confirmed, packed, shipped]) });
    renderApp('/account/orders/ENZ-00000001', api.fetch);

    const l1 = await screen.findByTestId('line-1');
    expect(within(l1).getByRole('button', { name: 'Cancel item' })).toBeTruthy();
    expect(within(l1).getByRole('button', { name: 'Change size' })).toBeTruthy();

    for (const id of ['line-2', 'line-3']) {
      const l = screen.getByTestId(id);
      expect(within(l).queryByRole('button', { name: 'Cancel item' })).toBeNull();
      expect(within(l).queryByRole('button', { name: 'Change size' })).toBeNull();
    }
    expect(within(screen.getByTestId('line-2')).getByText('Packed')).toBeTruthy();
  });

  it('hides the actions for a packed line even if the API flag still said it could change', async () => {
    signInAs();
    const stale = { ...packed, lineNo: 1, canCancel: true, canChangeSize: true };
    const api = mockApi({ 'GET /me/orders/ENZ-00000001': order([stale]) });
    renderApp('/account/orders/ENZ-00000001', api.fetch);
    const l = await screen.findByTestId('line-1');
    expect(within(l).queryByRole('button', { name: 'Cancel item' })).toBeNull();
  });

  it('cancels a confirmed line through the customer route', async () => {
    signInAs();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const api = mockApi({
      'GET /me/orders/ENZ-00000001': order([confirmed]),
      [`POST /me/orders/ENZ-00000001/lines/${confirmed.id}/cancel`]: {
        order: order([{ ...confirmed, status: 'cancelled', canCancel: false, canChangeSize: false }]),
      },
    });
    renderApp('/account/orders/ENZ-00000001', api.fetch);
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel item' }));
    expect(await screen.findByText('Cancelled')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel item' })).toBeNull();
  });

  it('changes size to another in-stock size of the same colour at the same price', async () => {
    signInAs();
    const api = mockApi({
      'GET /me/orders/ENZ-00000001': order([confirmed]),
      'GET /catalogue/styles/ENZ-M-TEE-014': style([
        {
          styleColourId: 'sc-blk',
          sizes: [
            size({ sizeCode: 'S', available: 0, inStock: false, price: '1499.00' }),
            size({ sizeCode: 'M', skuId: 'sku-m', price: '1499.00' }),
            size({ sizeCode: 'L', price: '1499.00' }),
            size({ sizeCode: 'XL', price: '1599.00' }),
          ],
        },
      ]),
      [`POST /me/orders/ENZ-00000001/lines/${confirmed.id}/change-size`]: order([
        { ...confirmed, skuCode: 'ENZ-M-TEE-014-BLK-L', status: 'allocated' },
      ]),
    });
    renderApp('/account/orders/ENZ-00000001', api.fetch);
    await userEvent.click(await screen.findByRole('button', { name: 'Change size' }));
    const picker = await screen.findByRole('group', { name: 'Choose a new size' });
    // Current size and the dearer XL are not offered; the sold-out S is shown but disabled.
    expect(within(picker).queryByRole('button', { name: /^M/ })).toBeNull();
    expect(within(picker).queryByRole('button', { name: /^XL/ })).toBeNull();
    expect((within(picker).getByRole('button', { name: /^S/ }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(within(picker).getByRole('button', { name: 'L' }));
    expect(await screen.findByText(/Size L/)).toBeTruthy();
    const call = api.calls.find((c) => c.path.endsWith('/change-size'));
    expect(call?.body).toEqual({ toSkuCode: 'ENZ-M-TEE-014-BLK-L' });
  });
});
