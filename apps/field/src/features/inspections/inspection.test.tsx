import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { InspectionDetail } from '../../api/types.js';
import { loadDraft } from '../../drafts/inspectionDraft.js';
import { json, ME, mockApi, problem, renderApp, TOKENS } from '../../test/utils.js';

const ID = '01900000-0000-7000-8000-0000000000a1';
const LINE = '01900000-0000-7000-8000-0000000000b1';

function detail(over: Partial<InspectionDetail> = {}): InspectionDetail {
  return {
    id: ID,
    inspectionNo: 'QI-000042',
    inspectionType: 'final',
    status: 'in_progress',
    result: 'pending',
    computedResult: 'pending',
    poId: 'po-1',
    lotQty: 500,
    codeLetter: 'H',
    sampleSize: 50,
    sampleInspected: null,
    scheduledOn: '2026-12-04',
    actualProductionSite: null,
    acceptCritical: 0,
    acceptMajor: 2,
    rejectMajor: 3,
    acceptMinor: 5,
    rejectMinor: 6,
    criticalCount: 0,
    majorCount: 0,
    minorCount: 0,
    measurementDefects: 0,
    notes: null,
    allowedActions: ['submit', 'cancel'],
    failedClasses: [],
    lots: [{ id: 'lot-1', poLineId: LINE, skuId: 's', styleId: 'st', sizeId: 'sz', lotQty: 500 }],
    defects: [],
    measurements: [],
    photos: [],
    ...over,
  };
}

const DEFECT_TYPES = [
  {
    id: 'd0',
    code: 'MEASUREMENT',
    name: 'Out of tolerance',
    defaultClass: 'major',
    isMeasurement: true,
    status: 'active',
  },
  {
    id: 'd1',
    code: 'HOLE',
    name: 'Hole, cut or tear',
    defaultClass: 'major',
    isMeasurement: false,
    status: 'active',
  },
  {
    id: 'd2',
    code: 'LOOSE_THREAD',
    name: 'Loose thread',
    defaultClass: 'minor',
    isMeasurement: false,
    status: 'active',
  },
];

/** API double for the inspection screens; `submit` decides each submit response. */
function api(submit: (n: number) => Response) {
  let current = detail();
  let submits = 0;
  const mock = mockApi({
    'POST /auth/refresh': TOKENS,
    'GET /auth/me': ME,
    'GET /field/qa/defect-types': DEFECT_TYPES,
    'GET /field/qa/inspections/:id': () => json(current),
    'POST /admin/files': {
      file: { id: 'file-1', originalName: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 3, status: 'pending' },
      uploadUrl: 'http://localhost:3000/api/v1/files/blob?op=put&key=k&exp=1&sig=s',
    },
    'PUT /files/blob': () => new Response(null, { status: 204 }),
    'POST /admin/files/:id/confirm': {
      id: 'file-1',
      originalName: 'p.jpg',
      mimeType: 'image/jpeg',
      status: 'stored',
    },
    'POST /field/qa/inspections/:id/photos': () => {
      const photo = {
        id: 'att-1',
        fileId: 'file-1',
        purpose: 'inspection_photo',
        caption: null,
        capturedAt: null,
        originalName: 'p.jpg',
        mimeType: 'image/jpeg',
      };
      current = { ...current, photos: [photo] };
      return json(photo, 201);
    },
    'POST /field/qa/inspections/:id/submit': () => {
      const res = submit(++submits);
      if (res.ok)
        current = {
          ...current,
          status: 'submitted',
          result: 'fail',
          computedResult: 'fail',
          majorCount: 3,
          minorCount: 1,
          sampleInspected: 50,
          failedClasses: ['major'],
        };
      return res.ok ? json(current) : res;
    },
  });
  return mock;
}

async function tally(user: ReturnType<typeof userEvent.setup>, label: string, times: number) {
  const btn = await screen.findByRole('button', { name: label });
  for (let i = 0; i < times; i++) await user.click(btn);
}

describe('inspection capture (UI-09)', () => {
  it('tallies defects by type and class, attaches a photo, submits the draft and shows the computed result', async () => {
    const { calls } = api(() => json({}));
    const user = userEvent.setup();
    renderApp(`/inspections/${ID}`, { signedIn: true });

    expect(await screen.findByText('QI-000042')).toBeTruthy();
    // Measurement defect types are computed from the grid, never tallied.
    expect(screen.queryByTestId('tally-MEASUREMENT')).toBeNull();

    await tally(user, 'Add HOLE major', 3);
    await tally(user, 'Add LOOSE_THREAD minor', 1);
    const totals = screen.getByTestId('tally-totals');
    expect(within(totals).getByText('Major 3')).toBeTruthy();
    expect(within(totals).getByText('Minor 1')).toBeTruthy();
    expect(screen.getByTestId('result-preview').textContent).toContain('FAIL (major)');

    // Re-class one hole as critical: the tally is per type and class.
    const holeRow = screen.getByTestId('tally-HOLE');
    await user.click(within(holeRow).getByText('Critical'));
    await user.click(within(holeRow).getByRole('button', { name: 'Add HOLE critical' }));
    await user.click(within(holeRow).getByRole('button', { name: 'Remove HOLE critical' }));

    // Photo: upload intent, PUT of the bytes, confirm, then attach to the inspection.
    const file = new File(['abc'], 'p.jpg', { type: 'image/jpeg' });
    const input = screen.getByTestId(`photo-input-qa:${ID}`) as HTMLInputElement;
    expect(input.getAttribute('accept')).toBe('image/*');
    expect(input.hasAttribute('capture')).toBe(true);
    await user.upload(input, file);
    expect(await screen.findByText('1 attached. At least one photo is needed to submit.')).toBeTruthy();
    const order = calls.map((c) => `${c.method} ${c.path}`);
    const i = order.indexOf('POST /admin/files');
    expect(order.slice(i, i + 4)).toEqual([
      'POST /admin/files',
      'PUT /files/blob',
      'POST /admin/files/file-1/confirm',
      `POST /field/qa/inspections/${ID}/photos`,
    ]);
    const attach = calls.find((c) => c.path.endsWith('/photos'))!;
    expect(attach.headers.get('Idempotency-Key')).toMatch(/^[\w-]{8,100}$/);
    expect((attach.body as { fileId: string }).fileId).toBe('file-1');

    await user.click(screen.getByRole('button', { name: 'Submit inspection' }));

    expect((await screen.findByTestId('result')).textContent).toBe('FAIL');
    expect(screen.getByText('Over the limit: major')).toBeTruthy();
    expect(screen.getByText('Major 3')).toBeTruthy();

    const submit = calls.find((c) => c.path.endsWith('/submit'))!;
    expect(submit.headers.get('Idempotency-Key')).toMatch(/^[\w-]{8,100}$/);
    expect(submit.body).toEqual({
      sampleInspected: 50,
      defects: [
        { defectCode: 'HOLE', defectClass: 'major', qty: 3 },
        { defectCode: 'LOOSE_THREAD', defectClass: 'minor', qty: 1 },
      ],
      pieces: [],
    });
    // A submitted inspection leaves no draft behind.
    expect(loadDraft(ID)).toBeNull();
  });

  it('reuses the Idempotency-Key when the inspector retries a failed submit', async () => {
    const { calls } = api((n) =>
      n === 1 ? problem(503, 'SERVICE_UNAVAILABLE', 'Try again later') : json({}),
    );
    const user = userEvent.setup();
    renderApp(`/inspections/${ID}`, { signedIn: true });
    await tally(user, 'Add HOLE major', 1);

    await user.click(screen.getByRole('button', { name: 'Submit inspection' }));
    expect(await screen.findByText('Try again later (SERVICE_UNAVAILABLE)')).toBeTruthy();
    // The pending key is kept in the draft, so even a restart would retry with it.
    const firstKey = calls.filter((c) => c.path.endsWith('/submit'))[0]!.headers.get('Idempotency-Key');
    expect(loadDraft(ID)?.submitKey).toBe(firstKey);

    await user.click(screen.getByRole('button', { name: 'Retry submit' }));
    expect((await screen.findByTestId('result')).textContent).toBe('FAIL');
    const keys = calls.filter((c) => c.path.endsWith('/submit')).map((c) => c.headers.get('Idempotency-Key'));
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it('keeps the draft on the phone: the tally, grid and notes survive closing the app', async () => {
    api(() => json({}));
    const user = userEvent.setup();
    const first = renderApp(`/inspections/${ID}`, { signedIn: true });
    await tally(user, 'Add HOLE major', 2);
    await user.type(screen.getByLabelText('Point of measure'), 'chest');
    await user.click(screen.getByRole('button', { name: 'Add POM' }));
    fireEvent.change(screen.getByLabelText('CHEST piece 1 (cm)'), { target: { value: '52.5' } });
    await user.type(screen.getByLabelText('Notes'), 'Shade ok');
    first.unmount();

    const saved = loadDraft(ID);
    expect(saved?.tally).toEqual({ 'HOLE|major': 2 });
    expect(saved?.sheets[0]?.values).toEqual({ '1|CHEST': '52.5' });

    renderApp(`/inspections/${ID}`, { signedIn: true });
    expect(await screen.findByLabelText('HOLE major count')).toBeTruthy();
    expect(screen.getByLabelText('HOLE major count').textContent).toBe('2');
    expect((screen.getByLabelText('CHEST piece 1 (cm)') as HTMLInputElement).value).toBe('52.5');
    expect((screen.getByLabelText('Notes') as HTMLTextAreaElement).value).toBe('Shade ok');
    await waitFor(() => expect(within(screen.getByTestId('tally-totals')).getByText('Major 2')).toBeTruthy());
  });
});
