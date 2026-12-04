import { Decimal } from '@enzi/domain-kernel';
import { describe, expect, it } from 'vitest';
import { allocate, applyCost, onlineAvailable, revalue } from './stock-math.js';

const d = Decimal.of;

describe('applyCost (weighted average, OD-45)', () => {
  it('re-weights the average on a valued receipt', () => {
    const r = applyCost({ avg: d('100'), basis: d('10') }, d('10'), d('200'));
    expect(r.avg.toString()).toBe('150');
    expect(r.basis.toString()).toBe('20');
    expect(r.value.toString()).toBe('2000');
  });
  it('values issues and unvalued moves at the current average without changing it', () => {
    const r = applyCost({ avg: d('150'), basis: d('20') }, d('-3'), null);
    expect(r.avg.toString()).toBe('150');
    expect(r.basis.toString()).toBe('17');
    expect(r.value.toString()).toBe('-450');
  });
  it('ignores a negative basis when receiving', () => {
    const r = applyCost({ avg: d('0'), basis: d('-2') }, d('4'), d('50'));
    expect(r.avg.toString()).toBe('50');
  });
});

describe('revalue (landed cost)', () => {
  it('splits the charge between stock on hand and COGS', () => {
    const r = revalue({ avg: d('100'), basis: d('5') }, d('100'), d('10'));
    expect(r.toStock.toString()).toBe('50');
    expect(r.toCogs.toString()).toBe('50');
    expect(r.avg.toString()).toBe('110');
  });
  it('sends everything to COGS when nothing is on hand', () => {
    const r = revalue({ avg: d('100'), basis: d('0') }, d('80'), d('10'));
    expect(r.toCogs.toString()).toBe('80');
    expect(r.avg.toString()).toBe('100');
  });
});

describe('onlineAvailable (AC-34)', () => {
  it('3 available with buffer 2 shows 1; 2 or fewer shows 0', () => {
    expect(onlineAvailable(3, 2)).toBe(1);
    expect(onlineAvailable(2, 2)).toBe(0);
    expect(onlineAvailable(1, 2)).toBe(0);
  });
});

describe('allocate', () => {
  it('takes the fullest bins first and refuses when short', () => {
    expect(
      allocate(
        [
          { id: 'a', free: 2 },
          { id: 'b', free: 5 },
        ],
        6,
      ),
    ).toEqual([
      { id: 'b', qty: 5 },
      { id: 'a', qty: 1 },
    ]);
    expect(allocate([{ id: 'a', free: 2 }], 3)).toBeNull();
  });
});
