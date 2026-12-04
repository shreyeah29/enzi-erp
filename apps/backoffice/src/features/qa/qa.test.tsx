import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ME, mockApi, renderApp, TOKENS } from '../../test/utils.js';

const std = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowVersion: 1 };

const inspection = (over: Record<string, unknown> = {}) => ({
  ...std,
  id: 'i1',
  inspectionNo: 'QI-000042',
  inspectionType: 'final',
  parentInspectionId: null,
  rootInspectionType: 'final',
  poId: 'po1',
  supplierId: 'sup',
  legalEntityId: 'le',
  locationId: null,
  actualProductionSite: null,
  inspectorUserId: 'u2',
  inspectorKind: 'enzi_staff',
  samplingPlanId: 'p1',
  lotQty: 500,
  codeLetter: 'H',
  sampleSize: 50,
  sampleInspected: 50,
  acceptCritical: 0,
  acceptMajor: 5,
  rejectMajor: 6,
  acceptMinor: 10,
  rejectMinor: 11,
  criticalCount: 0,
  majorCount: 2,
  minorCount: 3,
  measurementDefects: 0,
  scheduledOn: '2026-12-02',
  performedAt: '2026-12-02T10:00:00Z',
  computedResult: 'pass',
  result: 'pass',
  resultOverriddenAt: null,
  overrideReason: null,
  releasedAt: null,
  status: 'submitted',
  notes: null,
  inspectorName: 'Ravi Inspector',
  allowedActions: ['close'],
  failedClasses: [],
  lots: [{ id: 'lot1', poLineId: 'pl000001-x', skuId: 'k1', lotQty: 500, releasedQty: 0 }],
  defects: [],
  measurements: [],
  disposition: null,
  reInspections: [],
  photos: [],
  ...over,
});

function session(permissions: string[], detail: object, extra: Record<string, unknown> = {}) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    'GET /admin/qa/inspections/:id': detail,
    ...extra,
  });
}

describe('QA inspection detail', () => {
  it('releases a passed inspection after confirmation, and offers no disposition', async () => {
    const user = userEvent.setup();
    const { calls } = session(['qa.inspection.view', 'qa.release', 'qa.disposition.decide'], inspection(), {
      'POST /admin/qa/inspections/:id/release': { id: 'i1' },
    });
    renderApp('/quality/inspections/i1', { signedIn: true });
    await user.click(await screen.findByRole('button', { name: 'Release' }));
    expect(screen.queryByRole('button', { name: 'Dispose' })).toBeNull();
    const dialog = await screen.findByRole('dialog', { name: /Release QI-000042/ });
    await user.click(within(dialog).getByRole('button', { name: 'Release' }));
    await screen.findByText('QI-000042 released.');
    expect(calls.some((c) => c.method === 'POST' && c.path === '/admin/qa/inspections/i1/release')).toBe(
      true,
    );
  });

  it('offers dispose (not release) on a failed lot, and hides both without the permissions', async () => {
    const failed = inspection({
      result: 'fail',
      computedResult: 'fail',
      majorCount: 8,
      failedClasses: ['major'],
    });
    session(['qa.inspection.view', 'qa.release', 'qa.disposition.decide'], failed);
    const first = renderApp('/quality/inspections/i1', { signedIn: true });
    expect(await screen.findByRole('button', { name: 'Dispose' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull();
    first.unmount();

    session(['qa.inspection.view'], failed);
    renderApp('/quality/inspections/i1', { signedIn: true });
    await screen.findByText(/Failed on/);
    expect(screen.queryByRole('button', { name: 'Dispose' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Override result' })).toBeNull();
  });
});
