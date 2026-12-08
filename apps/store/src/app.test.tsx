import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { loadDevice } from './device/deviceStore.js';
import {
  baseRoutes,
  json,
  LOC,
  ME,
  mockApi,
  REG,
  renderApp,
  SALE,
  saleView,
  TEE_LINE,
  TILL,
  TOKENS,
} from './test/utils.js';

const HANDHELD = { mode: 'handheld' as const, locationId: LOC, locationLabel: 'MUM01' };

describe('ENZI Store shell', () => {
  it('signs in, then enrols the till with its register and device token', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      ...baseRoutes(),
      'POST /auth/login': TOKENS,
      'GET /store/pos/registers': [
        {
          id: REG,
          locationId: LOC,
          code: 'R1',
          name: 'Front till',
          deviceId: '00000000-0000-0000-0000-0000000000d1',
          cardTerminalRef: null,
          status: 'active',
          currentSessionId: null,
        },
      ],
    });
    renderApp('/', { signedIn: false, device: null });

    await user.type(await screen.findByLabelText(/Email/), 'asha@enzi.test');
    await user.type(screen.getByLabelText(/Password/), 'secret-pass');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('heading', { name: 'Set up this device' })).toBeTruthy();
    await user.click(screen.getByRole('combobox', { name: 'Register' }));
    await user.click(await screen.findByRole('option', { name: /R1 · Front till/, hidden: true }));
    await user.type(screen.getByLabelText(/Device token/), TILL.deviceToken!);
    await user.click(screen.getByRole('button', { name: 'Save device set-up' }));

    expect(await screen.findByText(/Register R1/)).toBeTruthy();
    expect(loadDevice()).toMatchObject({ mode: 'till', registerId: REG, deviceToken: TILL.deviceToken });
    expect(calls.find((c) => c.path === '/auth/login')!.body).toEqual({
      email: 'asha@enzi.test',
      password: 'secret-pass',
    });
  });

  it('a handheld shows the handheld navigation, not the till screens', async () => {
    mockApi({
      ...baseRoutes(),
      'GET /auth/me': {
        ...ME,
        permissions: [...ME.permissions, 'wms.putaway.execute', 'wms.pick.view', 'wms.pick.execute'],
      },
      'GET /store/wms/putaway-tasks': [],
    });
    renderApp('/', { device: HANDHELD });
    const nav = await screen.findByRole('navigation', { name: 'Primary' });
    expect(within(nav).getByText('Put away')).toBeTruthy();
    expect(within(nav).getByText('Pick')).toBeTruthy();
    expect(within(nav).queryByText('Sell')).toBeNull();
    expect(within(nav).queryByText('Session')).toBeNull();
  });
});

describe('Stock lookup (AC-30)', () => {
  it('shows group stock by location and similar items', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /store/pos/stock/group-enquiry': {
        sku: {
          id: TEE_LINE.skuId,
          skuCode: 'FLEX-TEE-OLV-M',
          styleName: 'Flex Tee',
          colourName: 'Olive',
          sizeCode: 'M',
        },
        totalFree: 7,
        locations: [
          {
            locationId: 'w1',
            code: 'BLR-WH',
            name: 'Bengaluru WH',
            type: 'warehouse',
            city: null,
            available: 5,
            reserved: 0,
            free: 5,
            damaged: 0,
            inTransit: 2,
          },
          {
            locationId: LOC,
            code: 'MUM01',
            name: 'Mumbai',
            type: 'store',
            city: null,
            available: 0,
            reserved: 0,
            free: 0,
            damaged: 0,
            inTransit: 0,
          },
          {
            locationId: 's2',
            code: 'DEL01',
            name: 'Delhi',
            type: 'store',
            city: null,
            available: 2,
            reserved: 0,
            free: 2,
            damaged: 0,
            inTransit: 0,
          },
        ],
      },
      // The API's shape: the enquired SKU plus its suggestions.
      'GET /store/pos/similar-items': {
        sku: { skuId: 'k1', skuCode: 'AIR-TEE-WHT-M', sizeCode: 'M', freeAtLocation: 0, freeInGroup: 5 },
        suggestions: [
          {
            skuId: 'x1',
            skuCode: 'AIR-TEE-BLK-M',
            styleName: 'Air Tee',
            colourCode: 'BLK',
            sizeCode: 'M',
            basis: 'curated',
            freeAtLocation: 3,
            freeInGroup: 9,
          },
        ],
      },
    });
    renderApp('/stock');
    await user.type(
      await screen.findByRole('textbox', { name: 'Scan or enter a barcode' }),
      '8901234567890{Enter}',
    );
    const group = await screen.findByRole('table', { name: 'Group stock' });
    expect(within(group).getByText(/DEL01 · Delhi/)).toBeTruthy();
    expect(within(group).getByText(/MUM01 · Mumbai \(this store\)/)).toBeTruthy();
    expect(screen.getByText('Free in group: 7')).toBeTruthy();
    const similar = await screen.findByRole('table', { name: 'Similar items' });
    expect(within(similar).getByText('AIR-TEE-BLK-M')).toBeTruthy();
    expect(calls.find((c) => c.path.endsWith('/group-enquiry'))!.url).toContain('barcode=8901234567890');
    expect(calls.find((c) => c.path.endsWith('/similar-items'))!.url).toContain(`location=${LOC}`);
  });
});

describe('Handheld and punch', () => {
  it('confirms a putaway by scanning item and destination bin', async () => {
    const user = userEvent.setup();
    const task = {
      id: '00000000-0000-0000-0000-0000000000a1',
      taskNo: 'PUT-0001',
      skuId: TEE_LINE.skuId,
      materialId: null,
      qty: '5',
      qtyPutAway: '0',
      qtyOpen: '5',
      fromBinCode: 'RCV-01',
      suggestedBinCode: 'A-01-01',
      status: 'open',
    };
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /auth/me': { ...ME, permissions: [...ME.permissions, 'wms.putaway.execute'] },
      'GET /store/wms/putaway-tasks': [task],
      'POST /store/wms/putaway-tasks/:id/confirm': { ...task, status: 'completed', toBinCode: 'A-01-01' },
    });
    renderApp('/putaway', { device: HANDHELD });
    await user.click(await screen.findByText('PUT-0001'));
    await user.type(screen.getByRole('textbox', { name: /Scan the item/ }), '8901234567890');
    await user.click(screen.getByRole('button', { name: 'Confirm putaway' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/confirm'))).toBe(true));
    const confirm = calls.find((c) => c.path.endsWith('/confirm'))!;
    expect(confirm.body).toEqual({
      fromBinCode: 'RCV-01',
      barcode: '8901234567890',
      toBinCode: 'A-01-01',
      qty: '5',
    });
    expect(confirm.headers.get('Idempotency-Key')).toBeTruthy();
  });

  it('punches in at the device location', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /store/hr/me/attendance': { days: [], punches: [] },
      'POST /store/hr/punch': () => json({ id: 'p1' }, 201),
    });
    renderApp('/punch');
    await user.click(await screen.findByRole('button', { name: 'Punch in' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/store/hr/punch')).toBe(true));
    expect(calls.find((c) => c.path === '/store/hr/punch')!.body).toEqual({
      direction: 'in',
      locationId: LOC,
      deviceRef: 'till-R1',
    });
  });
});

describe('Returns and exchanges (§6.10)', () => {
  it('finds the sale, records the returned line with reason and inspection, and completes to store credit', async () => {
    const user = userEvent.setup();
    const RET = '00000000-0000-0000-0000-00000000eeee';
    const original = saleView({
      status: 'completed',
      invoiceNo: 'MUM/0001',
      customerId: '00000000-0000-0000-0000-0000000000c9',
      completedAt: '2026-12-01T10:00:00Z',
      lines: [{ ...TEE_LINE, returnableQty: 1 }],
      payableAmount: '2499.00',
    });
    const retLine = {
      ...TEE_LINE,
      id: '00000000-0000-0000-0000-0000000000e9',
      qty: -1,
      lineNet: '-2499.00',
      returnOfSaleLineId: TEE_LINE.id,
      inspectionOutcome: 'resaleable',
    };
    let ret = saleView({
      id: RET,
      saleNo: 'S-000150',
      saleType: 'return',
      originalSaleId: SALE,
      customerId: original.customerId,
    });
    const { calls } = mockApi({
      ...baseRoutes(),
      'GET /store/pos/sales/lookup': [original],
      'POST /store/pos/returns': () => json(ret, 201),
      [`GET /store/pos/sales/${SALE}`]: original,
      [`GET /store/pos/sales/${RET}`]: () => json(ret),
      'GET /admin/reason-codes': [{ code: 'SIZE', description: 'Size or fit', requiresNote: false }],
      [`POST /store/pos/returns/${RET}/lines`]: () =>
        json(
          (ret = {
            ...ret,
            lines: [retLine],
            returnCreditAmount: '2499.00',
            refundAmount: '2499.00',
          }),
        ),
      [`POST /store/pos/returns/${RET}/complete`]: () =>
        json({
          ...ret,
          status: 'completed',
          creditNoteNo: 'CN/0001',
          receipt: {
            title: 'CREDIT NOTE',
            duplicate: false,
            cancelled: false,
            seller: {
              legalName: 'ENZI Retail Pvt Ltd',
              gstin: null,
              stateCode: null,
              store: 'Mumbai',
              storeCode: 'MUM01',
              city: null,
            },
            invoiceNo: null,
            creditNoteNo: 'CN/0001',
            originalInvoiceNo: 'MUM/0001',
            saleNo: 'S-000150',
            date: '2026-12-04T10:00:00Z',
            placeOfSupply: null,
            customer: null,
            lines: [],
            totals: {
              gross: '-2499.00',
              taxable: '0',
              cgst: '0',
              sgst: '0',
              rounding: '0',
              net: '0',
              payable: '0.00',
              refundToStoreCredit: '2499.00',
            },
            tenders: [],
            member: null,
          },
        }),
    });
    renderApp('/returns');

    await user.type(
      await screen.findByRole('textbox', { name: 'Scan the receipt barcode' }),
      'S-000101{Enter}',
    );
    await user.click(await screen.findByRole('button', { name: 'Start return' }));
    expect(await screen.findByText(/Original sale S-000101/)).toBeTruthy();

    await user.click(screen.getByRole('combobox', { name: 'Reason' }));
    await user.click(await screen.findByRole('option', { name: 'Size or fit', hidden: true }));
    await user.click(screen.getByRole('combobox', { name: 'Inspection' }));
    await user.click(await screen.findByRole('option', { name: 'Resaleable', hidden: true }));
    await user.click(screen.getByRole('button', { name: 'Add to return' }));
    expect(await screen.findByText('Refund to store credit')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'COMPLETE RETURN' }));
    expect(await screen.findByText('Credit note CN/0001')).toBeTruthy();

    expect(calls.find((c) => c.path === '/store/pos/returns')!.body).toEqual({
      sessionId: '00000000-0000-0000-0000-00000000cccc',
      originalSaleId: SALE,
    });
    expect(calls.find((c) => c.path.endsWith('/lines'))!.body).toEqual({
      originalSaleLineId: TEE_LINE.id,
      qty: 1,
      reasonCode: 'SIZE',
      inspectionOutcome: 'resaleable',
    });
    const done = calls.find((c) => c.path.endsWith('/complete'))!;
    expect(done.headers.get('X-Device-Token')).toBe(TILL.deviceToken);
    expect(done.headers.get('Idempotency-Key')).toBeTruthy();
  });
});
