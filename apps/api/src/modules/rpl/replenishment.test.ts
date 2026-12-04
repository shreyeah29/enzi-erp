import { describe, expect, it } from 'vitest';
import { allocateSku, rankStores, splitByCurve, storeNeed } from './replenishment.js';

describe('storeNeed (DQ 9.1)', () => {
  it('proposes max − (on hand + in transit) at or below min', () => {
    expect(storeNeed({ onHand: 2, inTransit: 1, minQty: 3, maxQty: 10 })).toBe(7);
    expect(storeNeed({ onHand: 0, inTransit: 0, minQty: 2, maxQty: 6 })).toBe(6);
  });
  it('proposes nothing above min', () => {
    expect(storeNeed({ onHand: 3, inTransit: 1, minQty: 3, maxQty: 10 })).toBe(0);
  });
  it('never goes negative', () => {
    expect(storeNeed({ onHand: 0, inTransit: 0, minQty: 0, maxQty: 0 })).toBe(0);
    expect(storeNeed({ onHand: -2, inTransit: 0, minQty: 0, maxQty: 0 })).toBe(2);
  });
});

describe('allocateSku (DQ 9.2)', () => {
  const c = (code: string, need: number, unitsSold: number, styleUnitsSold = 0) => ({
    locationId: code,
    locationCode: code,
    need,
    unitsSold,
    styleUnitsSold,
  });

  it('gives every store its need when the warehouse has enough', () => {
    const r = allocateSku(100, [c('A', 5, 1), c('B', 7, 9)]);
    expect(r.shortage).toBe(false);
    expect(r.lines.map((l) => [l.locationCode, l.rank, l.proposed])).toEqual([
      ['B', 1, 7],
      ['A', 2, 5],
    ]);
  });

  it('serves the best seller first in a shortage and never exceeds warehouse stock', () => {
    const r = allocateSku(10, [c('A', 6, 2), c('B', 6, 20), c('C', 6, 5)]);
    expect(r.shortage).toBe(true);
    expect(r.totalNeed).toBe(18);
    expect(r.lines.map((l) => [l.locationCode, l.proposed])).toEqual([
      ['B', 6],
      ['C', 4],
      ['A', 0],
    ]);
    expect(r.lines.reduce((s, l) => s + l.proposed, 0)).toBe(10);
  });

  it('falls back to style sales, then store code, on ties', () => {
    const ranked = rankStores([c('Z', 1, 0, 3), c('Y', 1, 0, 8), c('X', 1, 0, 3)]);
    expect(ranked.map((r) => r.locationCode)).toEqual(['Y', 'X', 'Z']);
  });

  it('treats negative warehouse stock as zero', () => {
    expect(allocateSku(-3, [c('A', 2, 0)]).lines[0]!.proposed).toBe(0);
  });
});

describe('splitByCurve (DQ 6.5)', () => {
  it('adds up exactly to the total', () => {
    const m = splitByCurve(10, [
      { key: 'S', pct: 33 },
      { key: 'M', pct: 33 },
      { key: 'L', pct: 34 },
    ]);
    expect([...m.values()].reduce((a, b) => a + b, 0)).toBe(10);
    expect(m.get('L')).toBe(4);
  });
  it('normalises percentages', () => {
    const m = splitByCurve(12, [
      { key: 'S', pct: 1 },
      { key: 'M', pct: 2 },
    ]);
    expect(m.get('S')).toBe(4);
    expect(m.get('M')).toBe(8);
  });
});
