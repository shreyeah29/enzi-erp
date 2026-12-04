import { Decimal } from '@enzi/domain-kernel';

/** One point of measure for one size, as released in the tech pack (spec §5.6, DQ 3.4). Values in cm. */
export interface PomTolerance {
  pomCode: string;
  description?: string;
  specCm: string;
  toleranceMinusCm: string;
  tolerancePlusCm: string;
}

export type MeasurementVerdict = 'within' | 'under' | 'over';

export interface MeasurementResult {
  pomCode: string;
  specCm: string;
  measuredCm: string;
  /** measured − spec (negative = short). */
  deviationCm: string;
  minCm: string;
  maxCm: string;
  withinTolerance: boolean;
  verdict: MeasurementVerdict;
}

const fmt = (d: Decimal) => d.toFixed(2);

/**
 * AC-12 (shared with QA): evaluate one measurement against the per-style, per-POM tolerance.
 * The allowed band is [spec − tolMinus, spec + tolPlus] and is inclusive: a deviation exactly equal to the tolerance
 * passes [ASM: the spec gives "tolerance −/+" without saying whether the limit itself passes; inclusive is the
 * usual reading of a ± tolerance].
 */
export function evaluateMeasurement(
  tol: Pick<PomTolerance, 'pomCode' | 'specCm' | 'toleranceMinusCm' | 'tolerancePlusCm'>,
  measuredCm: string | number,
): MeasurementResult {
  const spec = Decimal.of(tol.specCm);
  const minus = Decimal.of(tol.toleranceMinusCm);
  const plus = Decimal.of(tol.tolerancePlusCm);
  if (minus.isNegative() || plus.isNegative()) throw new Error('Tolerances must not be negative');
  const measured = Decimal.of(measuredCm);
  const min = spec.sub(minus);
  const max = spec.add(plus);
  const verdict: MeasurementVerdict = measured.lt(min) ? 'under' : measured.gt(max) ? 'over' : 'within';
  return {
    pomCode: tol.pomCode,
    specCm: fmt(spec),
    measuredCm: fmt(measured),
    deviationCm: fmt(measured.sub(spec)),
    minCm: fmt(min),
    maxCm: fmt(max),
    withinTolerance: verdict === 'within',
    verdict,
  };
}

export interface MeasurementSummary {
  results: MeasurementResult[];
  /** Number of measurements outside tolerance (the AC-12 count). */
  outOfTolerance: number;
  measured: number;
  /** Measurements for POMs the tech pack does not define for this size. Not counted either way. */
  unknownPoms: string[];
}

/** Evaluate a set of measurements (e.g. one inspected piece, or many pieces) and count those out of tolerance. */
export function evaluateMeasurements(
  specs: readonly PomTolerance[],
  measurements: readonly { pomCode: string; measuredCm: string | number }[],
): MeasurementSummary {
  const byPom = new Map(specs.map((s) => [s.pomCode, s]));
  const results: MeasurementResult[] = [];
  const unknown = new Set<string>();
  for (const m of measurements) {
    const s = byPom.get(m.pomCode);
    if (!s) {
      unknown.add(m.pomCode);
      continue;
    }
    results.push(evaluateMeasurement(s, m.measuredCm));
  }
  return {
    results,
    outOfTolerance: results.filter((r) => !r.withinTolerance).length,
    measured: results.length,
    unknownPoms: [...unknown],
  };
}

/**
 * Linear grading: the base size gets `baseValueCm`, and each step up (down) the scale adds (subtracts) `incrementCm`.
 * `sizes` must be in scale order. Returns size code -> value (2 dp). Throws when a graded value is not positive.
 */
export function gradeLinear(
  sizes: readonly string[],
  baseSize: string,
  baseValueCm: string | number,
  incrementCm: string | number,
): Record<string, string> {
  const baseIdx = sizes.indexOf(baseSize);
  if (baseIdx < 0) throw new Error(`Base size ${baseSize} is not in the scale`);
  const base = Decimal.of(baseValueCm);
  const inc = Decimal.of(incrementCm);
  const out: Record<string, string> = {};
  sizes.forEach((code, i) => {
    const v = base.add(inc.mul(i - baseIdx));
    if (!v.gt(0)) throw new Error(`Graded value for size ${code} is not positive`);
    out[code] = v.toFixed(2);
  });
  return out;
}
