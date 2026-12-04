import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, ME, mockApi, problem, renderApp, TOKENS } from '../../test/utils.js';

const ID = '0190f3a2-0000-7000-8000-000000000042';
const request = (over: Record<string, unknown> = {}) => ({
  id: ID,
  policyId: 'p1',
  policyCode: 'SENSITIVE_ROLE_GRANT',
  subjectType: 'iam.role_permission',
  subjectId: '0190f3a2-0000-7000-8000-000000000099',
  subjectSnapshot: { role: 'STORE_SUPERVISOR', permission: 'iam.user.manage', _excluded: [] },
  legalEntityId: null,
  locationId: null,
  requestedBy: '00000000-0000-0000-0000-0000000000ff',
  status: 'pending',
  currentStep: 1,
  stepDueAt: null,
  decidedAt: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  rowVersion: 1,
  decisions: [],
  ...over,
});

function setup(permissions = ['wf.approval.view', 'wf.approval.decide'], over: Record<string, unknown> = {}) {
  return mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': { ...ME, permissions },
    'GET /admin/approvals/inbox': [request(over)],
    [`GET /admin/approvals/${ID}`]: request(over),
    [`POST /admin/approvals/${ID}/decision`]: ({ body }: { body: unknown }) =>
      json({
        id: ID,
        status: (body as { decision: string }).decision === 'approve' ? 'approved' : 'rejected',
      }),
  });
}

describe('approvals', () => {
  it('lists the inbox and opens a request', async () => {
    setup();
    renderApp('/approvals', { signedIn: true });
    const row = await screen.findByText('iam.role_permission');
    await userEvent.setup().click(row);
    expect(await screen.findByText('Sensitive role grant request')).toBeTruthy();
    expect(screen.getByText('STORE_SUPERVISOR')).toBeTruthy();
  });

  it('requires a comment to reject, then sends it', async () => {
    const { calls } = setup();
    renderApp(`/approvals/${ID}`, { signedIn: true });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/comment is required to reject/i);
    expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/decision'))).toBe(false);

    await user.type(screen.getByLabelText(/Comment/), 'Not justified');
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/decision'))).toBe(true));
    expect(calls.find((c) => c.path.endsWith('/decision'))!.body).toEqual({
      decision: 'reject',
      comment: 'Not justified',
      channel: 'web',
    });
  });

  it('approves without a comment', async () => {
    const { calls } = setup();
    renderApp(`/approvals/${ID}`, { signedIn: true });
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/decision'))).toBe(true));
    expect(calls.find((c) => c.path.endsWith('/decision'))!.body).toEqual({
      decision: 'approve',
      channel: 'web',
    });
  });

  it('shows the API problem when a decision is refused', async () => {
    mockApi({
      'POST /auth/refresh': TOKENS,
      'GET /auth/me': { ...ME, permissions: ['wf.approval.view', 'wf.approval.decide'] },
      [`GET /admin/approvals/${ID}`]: request(),
      [`POST /admin/approvals/${ID}/decision`]: problem(409, 'APPROVAL_NOT_PENDING', 'Request is approved'),
    });
    renderApp(`/approvals/${ID}`, { signedIn: true });
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Request is approved (APPROVAL_NOT_PENDING)')).toBeTruthy();
  });

  it('hides decision buttons from the requester (maker-checker) and from users without decide', async () => {
    setup(['wf.approval.view', 'wf.approval.decide'], { requestedBy: ME.id });
    renderApp(`/approvals/${ID}`, { signedIn: true });
    expect(await screen.findByRole('button', { name: 'Cancel request' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('hides decision buttons without wf.approval.decide', async () => {
    setup(['wf.approval.view']);
    renderApp(`/approvals/${ID}`, { signedIn: true });
    expect(await screen.findByText('Sensitive role grant request')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
  });
});
