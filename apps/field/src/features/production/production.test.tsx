import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, ME, mockApi, renderApp, TOKENS } from '../../test/utils.js';

const PO = '01900000-0000-7000-8000-0000000000c1';
const order = {
  id: 'o1',
  poId: PO,
  poNo: 'PO-2026-0007',
  supplierCode: 'SUP1',
  supplierName: 'Tiruppur Knits',
  exFactoryDate: '2026-12-20',
  forecastExFactoryDate: null,
  actualExFactoryDate: null,
  lateAfter: '2026-12-27',
  lastUpdateOn: null,
  status: 'in_production',
  milestones: [
    {
      code: 'CUTTING',
      name: 'Cutting',
      seq: 1,
      status: 'done',
      plannedDate: '2026-12-01',
      forecastDate: null,
      actualDate: '2026-12-01',
      qtyCompleted: 500,
    },
    {
      code: 'SEWING',
      name: 'Sewing',
      seq: 2,
      status: 'in_progress',
      plannedDate: '2026-12-10',
      forecastDate: null,
      actualDate: null,
      qtyCompleted: 0,
    },
  ],
  progressUpdates: [],
  openDelay: null,
};

describe('production update', () => {
  it('posts progress with a photo uploaded through the field files endpoint and a forecast date', async () => {
    const { calls } = mockApi({
      'POST /auth/refresh': TOKENS,
      'GET /auth/me': { ...ME, permissions: ['prd.progress.update', 'hr.self.use'] },
      'GET /field/prd/orders/:id': order,
      'POST /field/prd/files': {
        file: {
          id: 'f-9',
          originalName: 'line.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 3,
          status: 'pending',
        },
        uploadUrl: '/api/v1/files/blob?op=put&key=k&exp=1&sig=s',
      },
      'PUT /files/blob': () => new Response(null, { status: 204 }),
      'POST /field/prd/files/:id/confirm': { id: 'f-9', originalName: 'line.jpg', status: 'stored' },
      'POST /field/prd/orders/:id/updates': () => json({ id: 'u1' }, 201),
    });
    const user = userEvent.setup();
    renderApp(`/production/${PO}`, { signedIn: true });

    expect(await screen.findByText('PO-2026-0007')).toBeTruthy();
    expect((screen.getByLabelText('Milestone') as HTMLSelectElement).value).toBe('SEWING');
    await user.type(screen.getByLabelText('Quantity completed'), '240');
    fireEvent.change(screen.getByLabelText('Forecast date for this milestone'), {
      target: { value: '2026-12-12' },
    });
    await user.upload(
      screen.getByTestId(`photo-input-prd:${PO}`),
      new File(['abc'], 'line.jpg', { type: 'image/jpeg' }),
    );
    expect(await screen.findByText(/1 photo\(s\) ready/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Post update' }));
    await screen.findByText('Progress update posted');

    const post = calls.find((c) => c.path === `/field/prd/orders/${PO}/updates`)!;
    expect(post.headers.get('Idempotency-Key')).toBeTruthy();
    expect(post.body).toMatchObject({
      milestoneCode: 'SEWING',
      qtyCompleted: 240,
      milestoneDone: false,
      forecastDate: '2026-12-12',
      photoFileIds: ['f-9'],
    });
    for (const c of calls.filter((x) => x.method === 'POST' && x.path.startsWith('/field/')))
      expect(c.headers.get('Idempotency-Key')).toBeTruthy();
  });
});
