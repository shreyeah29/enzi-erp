import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { mockApi, renderApp, size, style } from '../test/utils.js';

describe('product page availability (AC-34 UI)', () => {
  it('shows a size with buffered availability 0 as sold out and does not let it be chosen', async () => {
    const api = mockApi({
      'GET /catalogue/styles/ENZ-M-TEE-014': style([
        {
          colourName: 'Black',
          sizes: [
            size({ sizeCode: 'S', available: 0, inStock: false }),
            size({ sizeCode: 'M', available: 1 }),
            size({ sizeCode: 'L', available: 4 }),
          ],
        },
      ]),
    });
    renderApp('/p/ENZ-M-TEE-014', api.fetch);

    const s = await screen.findByRole('button', { name: 'S, sold out' });
    expect((s as HTMLButtonElement).disabled).toBe(true);
    expect(within(s).getByText('Sold out')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'M' }) as HTMLButtonElement).disabled).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'M' }));
    expect(screen.getByText('Only 1 left')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Add to bag' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the whole colourway as sold out when every size is at 0', async () => {
    const api = mockApi({
      'GET /catalogue/styles/ENZ-M-TEE-014': style([
        {
          sizes: [
            size({ sizeCode: 'M', available: 0, inStock: false }),
            size({ sizeCode: 'L', available: 0, inStock: false }),
          ],
        },
      ]),
    });
    renderApp('/p/ENZ-M-TEE-014', api.fetch);

    const btn = await screen.findByRole('button', { name: 'Sold out' });
    expect((btn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Add to bag' })).toBeNull();
    expect((screen.getByRole('button', { name: 'M, sold out' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('adds the chosen size to a new cart', async () => {
    const api = mockApi({
      'GET /catalogue/styles/ENZ-M-TEE-014': style([{ sizes: [size({ sizeCode: 'M' })] }]),
      'POST /cart': {
        cartToken: 'tok-abcdefghijklmnop',
        status: 'open',
        lines: [{ skuId: 'sku-M', qty: 1 }],
      },
    });
    renderApp('/p/ENZ-M-TEE-014', api.fetch);
    await userEvent.click(await screen.findByRole('button', { name: 'M' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add to bag' }));
    expect(await screen.findByText(/Added to your bag/)).toBeTruthy();
    expect(api.calls.find((c) => c.path === '/cart')?.body).toEqual({ lines: [{ skuId: 'sku-M', qty: 1 }] });
    expect(localStorage.getItem('enzi.cartToken')).toBe('tok-abcdefghijklmnop');
  });
});
