import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ME, mockApi, renderApp, TOKENS } from '../../test/utils.js';

const std = { createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowVersion: 1 };

const plan = (status: string, allowedActions: string[], extra: Record<string, unknown> = {}) => ({
  ...std,
  id: 'cp1',
  countNo: 'CNT-000007',
  locationId: 'loc1',
  countType: 'full_quarterly',
  scopeJson: {},
  scheduledOn: '2026-12-03',
  status,
  approvalRequestId: null,
  startedAt: '2026-12-03T04:00:00Z',
  countedAt: '2026-12-03T09:00:00Z',
  reviewedAt: null,
  reviewNote: null,
  postedAt: null,
  summary: { lines: 2, counted: 2, withVariance: 1, netVariance: -3, varianceValue: '-1230.0000' },
  allowedActions,
  ...extra,
});

const reviewerLines = [
  {
    ...std,
    id: 'l1',
    planId: 'cp1',
    skuId: 'aaaaaaaa-0000-0000-0000-000000000001',
    binId: 'b1',
    binCode: 'A-01-01',
    snapshotQty: 10,
    movementsSinceSnapshot: -2,
    countedQty: 5,
    variance: -3,
    unitCost: '410.0000',
    recountRequested: false,
    countedAt: '2026-12-03T08:00:00Z',
  },
  {
    ...std,
    id: 'l2',
    planId: 'cp1',
    skuId: 'bbbbbbbb-0000-0000-0000-000000000002',
    binId: 'b2',
    binCode: 'A-01-02',
    snapshotQty: 4,
    movementsSinceSnapshot: 0,
    countedQty: 4,
    variance: 0,
    unitCost: '410.0000',
    recountRequested: false,
    countedAt: '2026-12-03T08:00:00Z',
  },
];

function session(permissions: string[], routes: Record<string, unknown>) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    ...(routes as Record<string, object>),
  });
}

describe('INV count variance review', () => {
  it('shows system vs counted quantities and the variance, and posts variances for approval', async () => {
    const user = userEvent.setup();
    const { calls } = session(['inv.count.view', 'inv.count.review', 'inv.count.post'], {
      'GET /admin/inv/count-plans/:id': plan('reviewed', ['post', 'cancel']),
      'GET /admin/inv/count-plans/:id/lines': reviewerLines,
      'POST /admin/inv/count-plans/:id/post': plan('reviewed', ['post', 'cancel'], {
        approvalRequestId: 'ar1',
      }),
    });
    renderApp('/inventory/counts/cp1', { signedIn: true });

    const grid = await screen.findByRole('table', { name: 'Count lines' });
    const row = (await within(grid).findByText('A-01-01')).closest('tr')!;
    const cells = within(row)
      .getAllByRole('cell')
      .map((c) => c.textContent);
    // Snapshot 10, moved −2 since the snapshot → system 8; counted 5 → variance −3.
    expect(cells).toEqual(expect.arrayContaining(['10', '-2', '8', '5', '-3']));
    expect(within(grid).getByRole('columnheader', { name: /Variance value/ })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Post variances' }));
    const dialog = await screen.findByRole('dialog', { name: /Post CNT-000007/ });
    expect(within(dialog).getByText(/1 line\(s\) with variances/)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Post variances' }));
    await screen.findByText('Count CNT-000007 variances sent for approval.');
    expect(calls.some((c) => c.method === 'POST' && c.path === '/admin/inv/count-plans/cp1/post')).toBe(true);
  });

  it('hides posting without inv.count.post and offers review and recount on a counted plan', async () => {
    const user = userEvent.setup();
    const { calls } = session(['inv.count.view', 'inv.count.review'], {
      'GET /admin/inv/count-plans/:id': plan('counted', ['recount', 'review', 'cancel']),
      'GET /admin/inv/count-plans/:id/lines': reviewerLines,
      'POST /admin/inv/count-plans/:id/request-recount': plan('in_progress', ['submit', 'cancel']),
    });
    renderApp('/inventory/counts/cp1', { signedIn: true });
    await screen.findByRole('table', { name: 'Count lines' });
    expect(screen.queryByRole('button', { name: 'Post variances' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Mark reviewed' })).toBeTruthy();
    // Cancel needs inv.count.plan.
    expect(screen.queryByRole('button', { name: 'Cancel count' })).toBeNull();

    await user.click(await screen.findByRole('checkbox', { name: /Select A-01-01/ }));
    await user.click(screen.getByRole('button', { name: /Request recount \(1\)/ }));
    await screen.findByText('Recount requested on CNT-000007.');
    const post = calls.find((c) => c.path === '/admin/inv/count-plans/cp1/request-recount');
    expect(post?.body).toEqual({ lineIds: ['l1'] });
  });

  it('shows counters blind lines without system quantities or variance', async () => {
    session(['inv.count.view', 'inv.count.enter'], {
      'GET /admin/inv/count-plans/:id': plan('in_progress', ['submit', 'cancel']),
      'GET /admin/inv/count-plans/:id/lines': reviewerLines.map(
        ({ snapshotQty: _a, movementsSinceSnapshot: _b, variance: _c, unitCost: _d, ...blind }) => blind,
      ),
    });
    renderApp('/inventory/counts/cp1', { signedIn: true });
    const grid = await screen.findByRole('table', { name: 'Count lines' });
    await within(grid).findByText('A-01-01');
    const headers = within(grid)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(headers).not.toContain('Variance');
    expect(headers).not.toContain('System qty');
    expect(screen.getByRole('button', { name: 'Submit counts' })).toBeTruthy();
  });
});
