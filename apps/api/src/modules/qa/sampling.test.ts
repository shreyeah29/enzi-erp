import { describe, expect, it } from 'vitest';
import { computeResult, effectiveSampleSize, failedClasses, outOfTolerancePieces } from './sampling.js';

// AQL 4.0, General II, lot 501-1200: code letter J, n = 80, Ac 7 / Re 8 (ISO 2859-1 Table II-A).
const J = {
  codeLetter: 'J',
  sampleSize: 80,
  acceptCritical: 0,
  acceptMajor: 7,
  rejectMajor: 8,
  acceptMinor: 7,
  rejectMinor: 8,
};

describe('computeResult', () => {
  it('passes at the accept number and fails at the reject number', () => {
    expect(computeResult({ critical: 0, major: 7, minor: 7 }, J)).toBe('pass');
    expect(computeResult({ critical: 0, major: 8, minor: 0 }, J)).toBe('fail');
    expect(computeResult({ critical: 0, major: 0, minor: 8 }, J)).toBe('fail');
  });
  it('fails on any critical defect when accept_critical is 0 (OD-36)', () => {
    expect(computeResult({ critical: 1, major: 0, minor: 0 }, J)).toBe('fail');
    expect(computeResult({ critical: 1, major: 0, minor: 0 }, { ...J, acceptCritical: 1 })).toBe('pass');
  });
  it('lists the failing classes', () => {
    expect(failedClasses({ critical: 1, major: 9, minor: 2 }, J)).toEqual(['critical', 'major']);
    expect(failedClasses({ critical: 0, major: 0, minor: 0 }, J)).toEqual([]);
  });
});

describe('sample size and measurement defects', () => {
  it('inspects the whole lot when the plan sample exceeds it', () => {
    expect(effectiveSampleSize(3, 2)).toBe(2);
    expect(effectiveSampleSize(80, 1000)).toBe(80);
  });
  it('counts each garment with any out-of-tolerance point once', () => {
    expect(
      outOfTolerancePieces([
        { poLineId: 'a', pieceNo: 1, withinTolerance: false },
        { poLineId: 'a', pieceNo: 1, withinTolerance: false },
        { poLineId: 'a', pieceNo: 2, withinTolerance: true },
        { poLineId: 'b', pieceNo: 1, withinTolerance: false },
      ]),
    ).toBe(2);
  });
});
