import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ME, mockApi, renderApp, TOKENS } from '../../test/utils.js';

const std = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowVersion: 1 };

const receipt = {
  ...std,
  id: 'r1',
  receiptNo: 'GRN-000003',
  locationId: 'loc1',
  sourceType: 'shipment',
  sourceId: 's1',
  sourceRef: 'SHP-12',
  inTransitLocationId: null,
  expectedCartons: 4,
  status: 'completed_with_variance',
  inspectionStatus: 'pending',
  note: null,
  completedAt: '2026-12-02T10:00:00Z',
  releasedAt: null,
  scannedUnits: '95',
  scannedCartons: 4,
  allowedActions: [],
  lines: [
    {
      ...std,
      id: 'rl1',
      receiptId: 'r1',
      lineNo: 1,
      skuId: 'k1',
      skuCode: 'LEG-001-BLK-M',
      materialId: null,
      poLineId: null,
      qtyExpected: '100',
      qtyReceived: '95',
      qtyDamaged: '0',
      qtyExcess: '0',
      qtyShort: '5',
      qtyReleased: '0',
      qtyRejected: '0',
    },
  ],
  discrepancies: [
    {
      ...std,
      id: 'd1',
      discrepancyNo: 'DSC-000001',
      receiptId: 'r1',
      receiptLineId: 'rl1',
      discrepancyType: 'short',
      qty: '5',
      status: 'open',
      exceptionId: null,
      resolutionReasonCode: null,
      resolutionNote: null,
      resolvedAt: null,
      photos: [],
    },
  ],
};

describe('WMS receipt detail', () => {
  it('shows shortages and gates the receipt check and discrepancy resolution on permissions', async () => {
    mockApi({
      'POST /auth/refresh': TOKENS,
      'GET /auth/me': { ...ME, permissions: ['wms.receipt.view', 'wms.receipt.release'] },
      'GET /admin/wms/receipts/:id': receipt,
    });
    renderApp('/warehouse/receipts/r1', { signedIn: true });
    const lines = await screen.findByRole('table', { name: 'Receipt lines' });
    expect(within(lines).getByText('LEG-001-BLK-M')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Record receipt check' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Complete receipt' })).toBeNull();
    const disc = screen.getByRole('table', { name: 'Discrepancies' });
    expect(within(disc).getByText('DSC-000001')).toBeTruthy();
    // wms.discrepancy.resolve is missing.
    expect(within(disc).queryByRole('button', { name: 'Resolve' })).toBeNull();
  });
});
