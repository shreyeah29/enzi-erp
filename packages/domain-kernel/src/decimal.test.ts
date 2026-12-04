import { describe, expect, it } from 'vitest';
import { Decimal, dec } from './decimal.js';

describe('Decimal', () => {
  it('does exact arithmetic', () => {
    expect(dec('0.1').add('0.2').toString()).toBe('0.3');
    expect(dec('1234.5678').mul('3').toFixed(4)).toBe('3703.7034');
    expect(dec('10').div('3').toFixed(4)).toBe('3.3333');
    expect(dec('-2.5').round(0).toString()).toBe('-3');
    expect(dec('2.345').round(2).toFixed(2)).toBe('2.35');
  });

  it('floors', () => {
    expect(dec('3.99').floor().toString()).toBe('3');
    expect(dec('-3.01').floor().toString()).toBe('-4');
  });

  it('allocates without losing a paisa', () => {
    const parts = dec('100.00').allocate([1, 1, 1], 2);
    expect(parts.map((p) => p.toFixed(2))).toEqual(['33.34', '33.33', '33.33']);
    expect(Decimal.sum(parts).toFixed(2)).toBe('100.00');
    const byWeight = dec('1000').allocate(['12.5', '7.5', '30'], 4);
    expect(Decimal.sum(byWeight).toFixed(4)).toBe('1000.0000');
    expect(byWeight[0]!.toFixed(4)).toBe('250.0000');
  });

  it('rejects garbage', () => {
    expect(() => dec('abc')).toThrow();
    expect(() => dec('1').div(0)).toThrow();
  });
});
