import { describe, expect, it } from 'vitest';
import { evaluateMeasurement, evaluateMeasurements, gradeLinear } from './measurement.js';

const chest = { pomCode: 'CHEST_W', specCm: '52.00', toleranceMinusCm: '1.00', tolerancePlusCm: '1.50' };

describe('AC-12 evaluateMeasurement (per-POM tolerance)', () => {
  it('passes values inside the band and on its edges (inclusive)', () => {
    expect(evaluateMeasurement(chest, '52').withinTolerance).toBe(true);
    expect(evaluateMeasurement(chest, '51').verdict).toBe('within');
    expect(evaluateMeasurement(chest, 53.5).verdict).toBe('within');
  });

  it('flags values below spec − tolMinus as under and above spec + tolPlus as over', () => {
    const under = evaluateMeasurement(chest, '50.99');
    expect(under).toMatchObject({ withinTolerance: false, verdict: 'under', deviationCm: '-1.01' });
    const over = evaluateMeasurement(chest, '53.6');
    expect(over).toMatchObject({ withinTolerance: false, verdict: 'over', minCm: '51.00', maxCm: '53.50' });
  });

  it('uses asymmetric tolerances per POM', () => {
    const tight = { pomCode: 'NECK', specCm: '20', toleranceMinusCm: '0', tolerancePlusCm: '0.5' };
    expect(evaluateMeasurement(tight, '19.9').verdict).toBe('under');
    expect(evaluateMeasurement(tight, '20.5').verdict).toBe('within');
  });

  it('rejects negative tolerances', () => {
    expect(() => evaluateMeasurement({ ...chest, toleranceMinusCm: '-1' }, '52')).toThrow();
  });
});

describe('AC-12 evaluateMeasurements counts out-of-tolerance points', () => {
  it('counts flagged measurements and reports unknown POMs', () => {
    const specs = [chest, { pomCode: 'LENGTH', specCm: '70', toleranceMinusCm: '1', tolerancePlusCm: '1' }];
    const s = evaluateMeasurements(specs, [
      { pomCode: 'CHEST_W', measuredCm: '52.4' },
      { pomCode: 'CHEST_W', measuredCm: '49' },
      { pomCode: 'LENGTH', measuredCm: '72' },
      { pomCode: 'SLEEVE', measuredCm: '20' },
    ]);
    expect(s.measured).toBe(3);
    expect(s.outOfTolerance).toBe(2);
    expect(s.unknownPoms).toEqual(['SLEEVE']);
  });
});

describe('gradeLinear', () => {
  it('grades up and down from the base size', () => {
    expect(gradeLinear(['S', 'M', 'L', 'XL'], 'M', '52', '2.5')).toEqual({
      S: '49.50',
      M: '52.00',
      L: '54.50',
      XL: '57.00',
    });
  });
  it('rejects an unknown base size and non-positive values', () => {
    expect(() => gradeLinear(['S', 'M'], 'XL', '52', '2')).toThrow();
    expect(() => gradeLinear(['XS', 'S', 'M'], 'M', '2', '2')).toThrow();
  });
});
