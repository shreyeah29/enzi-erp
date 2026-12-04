import { describe, expect, it } from 'vitest';
import { ean13CheckDigit, internalEan13, isValidEan13 } from './barcode.js';

describe('EAN-13', () => {
  it('computes check digits', () => {
    expect(ean13CheckDigit('400638133393')).toBe(1); // 4006381333931
    expect(isValidEan13('4006381333931')).toBe(true);
    expect(isValidEan13('4006381333932')).toBe(false);
  });

  it('generates restricted-circulation numbers', () => {
    const v = internalEan13(42);
    expect(v).toMatch(/^200000000042\d$/);
    expect(isValidEan13(v)).toBe(true);
  });
});
