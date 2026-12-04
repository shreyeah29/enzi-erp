import { describe, expect, it } from 'vitest';
import {
  cellKey,
  clearDraft,
  draftIds,
  type InspectionDraft,
  loadDraft,
  previewFailedClasses,
  saveDraft,
  submitBody,
  tallyKey,
} from './inspectionDraft.js';

const draft: InspectionDraft = {
  version: 1,
  inspectionId: 'i-1',
  updatedAt: '2026-12-04T00:00:00.000Z',
  sampleInspected: 32,
  tally: { [tallyKey('HOLE', 'major')]: 2, [tallyKey('LOOSE_THREAD', 'minor')]: 0 },
  sheets: [
    {
      poLineId: 'l-1',
      poms: ['CHEST', 'LENGTH'],
      pieces: 2,
      values: { [cellKey(1, 'CHEST')]: '52.5', [cellKey(1, 'LENGTH')]: '70', [cellKey(2, 'CHEST')]: ' ' },
    },
  ],
  notes: ' ok ',
};

describe('inspection draft', () => {
  it('is saved on the device and read back after a reload', () => {
    expect(saveDraft(draft)).toBe(true);
    const back = loadDraft('i-1');
    expect(back?.tally).toEqual(draft.tally);
    expect(back?.sheets).toEqual(draft.sheets);
    expect(draftIds().has('i-1')).toBe(true);
    clearDraft('i-1');
    expect(loadDraft('i-1')).toBeNull();
  });

  it('ignores corrupt or foreign records', () => {
    localStorage.setItem('enzi.field.inspection-draft.i-2', '{not json');
    expect(loadDraft('i-2')).toBeNull();
    localStorage.setItem('enzi.field.inspection-draft.i-3', JSON.stringify({ ...draft, inspectionId: 'x' }));
    expect(loadDraft('i-3')).toBeNull();
  });

  it('becomes the submit body: zero tallies and blank cells are dropped', () => {
    expect(submitBody(draft)).toEqual({
      sampleInspected: 32,
      defects: [{ defectCode: 'HOLE', defectClass: 'major', qty: 2 }],
      pieces: [
        {
          poLineId: 'l-1',
          pieceNo: 1,
          values: [
            { pomCode: 'CHEST', measuredCm: '52.5' },
            { pomCode: 'LENGTH', measuredCm: '70' },
          ],
        },
      ],
      notes: 'ok',
    });
  });

  it('previews the result with the API rule (critical > accept, major/minor >= reject)', () => {
    const limits = { acceptCritical: 0, rejectMajor: 3, rejectMinor: 5 };
    expect(previewFailedClasses({ critical: 0, major: 2, minor: 4 }, limits)).toEqual([]);
    expect(previewFailedClasses({ critical: 1, major: 3, minor: 5 }, limits)).toEqual([
      'critical',
      'major',
      'minor',
    ]);
  });
});
