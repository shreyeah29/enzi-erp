import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ME, mockApi, renderApp, TOKENS } from '../test/utils.js';

const std = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowVersion: 1 };

function session(permissions: string[], routes: Record<string, object>) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    ...routes,
  });
}

const colour = (id: string, code: string, name: string) => ({
  ...std,
  id,
  styleId: 's1',
  colourId: `c-${id}`,
  code,
  dropReleaseId: null,
  bulkApproved: false,
  bulkApprovedAt: null,
  firstPoApprovedAt: null,
  status: 'active',
  colourCode: code.split('-').pop(),
  colourName: name,
});
const sku = (id: string, sc: string, scCode: string, size: string, sort: number, barcode: string | null) => ({
  ...std,
  id,
  styleColourId: sc,
  sizeId: `z-${size}`,
  skuCode: `${scCode}-${size}`,
  unitWeightKg: null,
  hasActivity: false,
  status: 'active',
  sizeCode: size,
  sortOrder: sort,
  styleColourCode: scCode,
  primaryBarcode: barcode,
});

const style = {
  ...std,
  id: 's1',
  styleCode: 'LEG-001',
  name: 'Studio legging',
  categoryId: 'cat',
  gender: 'women',
  seasonId: 'ss',
  collectionId: null,
  sizeScaleId: 'scale',
  hsnCodeId: null,
  description: null,
  careInstructions: null,
  isApparel: true,
  referencedAt: null,
  status: 'in_development',
  categoryCode: 'LEGGINGS',
  seasonCode: 'SS27',
  sizeScaleCode: 'XS-XL',
  hsnCode: null,
  allowedActions: ['approve', 'discontinue'],
  colours: [colour('sc1', 'LEG-001-BLK', 'Black'), colour('sc2', 'LEG-001-NVY', 'Navy')],
  skus: [
    sku('k1', 'sc1', 'LEG-001-BLK', 'M', 3, '890000000001'),
    sku('k2', 'sc1', 'LEG-001-BLK', 'S', 2, '890000000002'),
    sku('k3', 'sc2', 'LEG-001-NVY', 'S', 2, null),
  ],
  technologies: [],
};

describe('PIM style detail', () => {
  it('renders the SKU matrix as colourways by sizes in size order and hides non-UI actions', async () => {
    session(['pim.style.view', 'pim.style.manage'], {
      'GET /admin/pim/styles/:id': style,
      'GET /admin/pim/styles/:id/completeness': { missing: [] },
      'GET /admin/pim/seasons': [],
      'GET /admin/pim/categories': [],
      'GET /admin/pim/size-scales': [],
      'GET /admin/pim/colours': [],
    });
    renderApp('/pim/styles/s1', { signedIn: true });
    const matrix = await screen.findByRole('table', { name: 'SKU matrix' });
    const headers = within(matrix)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(headers.indexOf('S')).toBeGreaterThan(-1);
    expect(headers.indexOf('S')).toBeLessThan(headers.indexOf('M'));
    expect(within(matrix).getByText('LEG-001-BLK-M')).toBeTruthy();
    expect(within(matrix).getByText('LEG-001-NVY-S')).toBeTruthy();
    // Navy has no M SKU, and its S SKU has no barcode yet.
    expect(within(matrix).queryByText('LEG-001-NVY-M')).toBeNull();
    expect(within(matrix).getAllByText('No barcode')).toHaveLength(1);
    // 'approve' is decided in the approvals inbox, so only 'discontinue' shows as a button.
    expect(screen.getByRole('button', { name: /discontinue/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^approve$/i })).toBeNull();
  });
});

const exception = {
  ...std,
  id: 'e1',
  exceptionNo: 'EX-000101',
  exceptionType: 'po_ex_factory_slip',
  sourceType: 'purchase_order',
  sourceId: 'po1',
  title: 'Ex-factory date slipped',
  severity: 'high',
  legalEntityId: null,
  locationId: null,
  ownerUserId: ME.id,
  ownerName: ME.displayName,
  deadlineAt: '2026-12-10T12:30:00Z',
  status: 'acknowledged',
  data: {},
  resolutionNote: null,
  resolvedAt: null,
  escalatedAt: null,
  closedAt: null,
  events: [],
};

describe('CTL exception detail', () => {
  it('requires a reason and a note to resolve, then posts both', async () => {
    const user = userEvent.setup();
    const { calls } = session(['ctl.exception.view'], {
      'GET /admin/ctl/exceptions/:id': exception,
      'POST /admin/ctl/exceptions/:id/resolve': { ...exception, status: 'resolved' },
    });
    renderApp('/control-tower/exceptions/e1', { signedIn: true });
    await user.click(await screen.findByRole('button', { name: 'Resolve' }));
    const drawer = await screen.findByRole('dialog', { name: /Resolve EX-000101/ });
    await user.click(within(drawer).getByRole('button', { name: 'Resolve' }));
    expect(await within(drawer).findByText('Reason code is required')).toBeTruthy();
    expect(within(drawer).getByText('Note is required')).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith('/resolve'))).toBe(false);

    await user.type(within(drawer).getByRole('textbox', { name: /Reason code/ }), 'supplier_delay');
    await user.type(within(drawer).getByRole('textbox', { name: /Note/ }), 'New date agreed with the mill');
    await user.click(within(drawer).getByRole('button', { name: 'Resolve' }));
    await screen.findByText('EX-000101 resolved.');
    const post = calls.find((c) => c.path === '/admin/ctl/exceptions/e1/resolve');
    expect(post?.body).toEqual({ reasonCode: 'SUPPLIER_DELAY', note: 'New date agreed with the mill' });
  });

  it('hides reassign and close without the permissions', async () => {
    session(['ctl.exception.view'], { 'GET /admin/ctl/exceptions/:id': exception });
    renderApp('/control-tower/exceptions/e1', { signedIn: true });
    await screen.findByRole('button', { name: 'Resolve' });
    expect(screen.queryByRole('button', { name: 'Reassign' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });
});

describe('SRC purchase order detail', () => {
  it('shows the colour-by-size quantity matrix and only permitted actions', async () => {
    const line = (id: string, sc: string, size: string, sort: number, qty: string) => ({
      ...std,
      id,
      poId: 'po1',
      lineNo: Number(id.slice(1)),
      skuId: id,
      skuCode: `${sc}-${size}`,
      styleColourCode: sc,
      sizeCode: size,
      sizeSort: sort,
      materialId: null,
      materialCode: null,
      materialName: null,
      description: null,
      uom: 'PCS',
      qtyOrdered: qty,
      qtyShipped: '0',
      qtyOpen: qty,
      unitPrice: '410.00',
      exFactoryDate: '2027-01-15',
      status: 'open',
    });
    session(['src.po.view', 'src.po.submit'], {
      'GET /admin/src/purchase-orders/:id': {
        ...std,
        id: 'po1',
        poNo: 'PO-2627-000012',
        poType: 'finished_goods',
        supplierId: 'sup',
        supplierCode: 'SUP-1',
        supplierName: 'Tiruppur Knits',
        currency: 'INR',
        poDate: '2026-12-01',
        exFactoryDate: '2027-01-15',
        incoterm: 'FOB',
        totalAmount: '49200.00',
        status: 'draft',
        approvalRequestId: null,
        notes: null,
        allowedActions: ['submit', 'cancel'],
        lines: [line('l1', 'LEG-001-BLK', 'M', 3, '40'), line('l2', 'LEG-001-BLK', 'S', 2, '80')],
        revisions: [],
      },
    });
    renderApp('/sourcing/purchase-orders/po1', { signedIn: true });
    const matrix = await screen.findByRole('table', { name: 'Order quantities by colour and size' });
    expect(within(matrix).getByText('120')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Submit for approval' })).toBeTruthy();
    // Cancel is allowed on the document but the user lacks src.po.cancel.
    expect(screen.queryByRole('button', { name: 'Cancel PO' })).toBeNull();
  });
});
