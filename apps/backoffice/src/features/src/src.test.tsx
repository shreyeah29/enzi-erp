import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, ME, mockApi, renderApp, TOKENS } from '../../test/utils.js';

const std = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowVersion: 1 };

function session(permissions: string[], routes: Record<string, unknown>) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    ...(routes as Record<string, object>),
  });
}

const bank = (status: string, last4: string) => ({
  id: `b-${status}`,
  supplierId: 'sup1',
  bankName: 'HDFC Bank',
  accountName: 'Tiruppur Knits',
  accountNoMasked: `****${last4}`,
  swiftBic: null,
  ibanMasked: null,
  currency: 'INR',
  status,
  requestedBy: null,
  approvalRequestId: status === 'active' ? null : 'apr1',
  verifiedBy: null,
  verifiedAt: null,
});

const supplier = {
  ...std,
  id: 'sup1',
  supplierCode: 'TK01',
  legalName: 'Tiruppur Knits',
  supplierType: 'factory',
  countryCode: 'IN',
  currency: 'INR',
  paymentTermId: null,
  taxId: null,
  defaultIncoterm: null,
  sourcingModelDefault: null,
  email: null,
  status: 'approved',
  legacyCapture: false,
  sites: [],
  contacts: [],
  sourcingModels: [],
  bankAccount: { active: bank('active', '4321'), pending: null },
};

describe('SRC supplier bank details', () => {
  it('shows the account masked and offers no reveal without src.supplier.bank.view', async () => {
    session(['src.supplier.view'], {
      'GET /admin/src/suppliers/:id': supplier,
      'GET /admin/src/contracts': [],
    });
    renderApp('/sourcing/suppliers/sup1', { signedIn: true });
    const table = await screen.findByRole('table', { name: 'Bank accounts' });
    expect(within(table).getByText('****4321')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Reveal/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Change bank details/ })).toBeNull();
  });

  it('reveals the account number on demand with the permission', async () => {
    const user = userEvent.setup();
    const { calls } = session(['src.supplier.view', 'src.supplier.bank.view'], {
      'GET /admin/src/suppliers/:id': supplier,
      'GET /admin/src/contracts': [],
      'GET /admin/src/suppliers/:id/bank-account': () =>
        json({ ...bank('active', '4321'), accountNo: '50100012344321', iban: null }),
    });
    renderApp('/sourcing/suppliers/sup1', { signedIn: true });
    // Nothing is fetched in clear until the user asks.
    await screen.findByText('****4321');
    expect(calls.some((c) => c.path.endsWith('/bank-account'))).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Reveal account number' }));
    expect(await screen.findByText('50100012344321')).toBeTruthy();
    const call = calls.find((c) => c.path === '/admin/src/suppliers/sup1/bank-account');
    expect(call?.url).toContain('reveal=true');
  });
});

describe('SRC new PO', () => {
  it('posts colour × size matrix quantities as matrix lines', async () => {
    const user = userEvent.setup();
    const sku = (id: string, sc: string, size: string, sort: number) => ({
      ...std,
      id,
      styleColourId: sc,
      sizeId: `z-${size}`,
      skuCode: `LEG-001-${sc === 'sc1' ? 'BLK' : 'NVY'}-${size}`,
      unitWeightKg: null,
      hasActivity: false,
      status: 'active',
      sizeCode: size,
      sortOrder: sort,
      styleColourCode: '',
      primaryBarcode: null,
    });
    const style = {
      ...std,
      id: 's1',
      styleCode: 'LEG-001',
      name: 'Studio legging',
      status: 'active',
      allowedActions: [],
      technologies: [],
      colours: [
        { ...std, id: 'sc1', code: 'LEG-001-BLK', colourName: 'Black', status: 'active' },
        { ...std, id: 'sc2', code: 'LEG-001-NVY', colourName: 'Navy', status: 'active' },
      ],
      skus: [sku('k1', 'sc1', 'S', 2), sku('k2', 'sc1', 'M', 3), sku('k3', 'sc2', 'S', 2)],
    };
    const { calls } = session(['src.po.view', 'src.po.create', 'org.location.view', 'pim.style.view'], {
      'GET /admin/src/suppliers': [{ ...supplier, bankAccount: undefined }],
      'GET /admin/src/contracts': [],
      'GET /admin/locations': [
        { ...std, id: 'wh1', code: 'BLR-WH', name: 'Bengaluru warehouse', type: 'warehouse' },
      ],
      'GET /admin/pim/styles': [style],
      'GET /admin/pim/styles/:id': style,
      'POST /admin/src/purchase-orders': () => json({ ...std, id: 'po9', poNo: 'PO-2627-000099' }, 201),
      'GET /admin/src/purchase-orders/:id': () => json({}, 200),
    });
    renderApp('/sourcing/purchase-orders/new', { signedIn: true });
    await screen.findByRole('heading', { name: 'New purchase order' });

    await user.click(screen.getByRole('combobox', { name: /^Supplier/ }));
    await user.click(await screen.findByRole('option', { name: /TK01/, hidden: true }));
    await user.click(screen.getByRole('combobox', { name: /^Ship to/ }));
    await user.click(await screen.findByRole('option', { name: /BLR-WH/, hidden: true }));
    await user.type(screen.getByLabelText(/Ex-factory date/), '2027-02-15');
    await user.click(screen.getByRole('combobox', { name: 'Add a style' }));
    await user.click(await screen.findByRole('option', { name: /LEG-001/, hidden: true }));

    const matrix = await screen.findByRole('table', { name: 'Quantities for LEG-001' });
    await user.type(within(matrix).getByRole('textbox', { name: 'LEG-001-BLK-S' }), '40');
    await user.type(within(matrix).getByRole('textbox', { name: 'LEG-001-NVY-S' }), '25');
    await user.type(screen.getByRole('textbox', { name: 'Unit price' }), '410');
    await user.click(screen.getByRole('button', { name: 'Create draft PO' }));

    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST' && c.path === '/admin/src/purchase-orders');
    expect(post?.body).toMatchObject({
      poType: 'finished_goods',
      supplierId: 'sup1',
      shipToLocationId: 'wh1',
      exFactoryDate: '2027-02-15',
      matrix: [
        {
          styleColourId: 'sc1',
          unitPrice: '410',
          exFactoryDate: '2027-02-15',
          sizes: [{ skuId: 'k1', qty: '40' }],
        },
        { styleColourId: 'sc2', unitPrice: '410', sizes: [{ skuId: 'k3', qty: '25' }] },
      ],
    });
  });
});
