/** Accept / reject numbers of one sampling-plan band for one lot (spec §5.8). */
export interface BandLimits {
  codeLetter: string;
  sampleSize: number;
  acceptCritical: number;
  acceptMajor: number;
  rejectMajor: number;
  acceptMinor: number;
  rejectMinor: number;
}

export interface DefectCounts {
  critical: number;
  major: number;
  minor: number;
}

export type InspectionResult = 'pass' | 'fail';

/**
 * Result computation [ARCH] (spec §5.8): fail if critical defects > accept_critical, or major ≥ reject_major, or
 * minor ≥ reject_minor for the band of the lot quantity. Pass otherwise.
 */
export function computeResult(c: DefectCounts, b: BandLimits): InspectionResult {
  if (c.critical > b.acceptCritical) return 'fail';
  if (c.major >= b.rejectMajor) return 'fail';
  if (c.minor >= b.rejectMinor) return 'fail';
  return 'pass';
}

/** Which classes break their limit (for the inspection screen and the exception text). */
export function failedClasses(c: DefectCounts, b: BandLimits): ('critical' | 'major' | 'minor')[] {
  const out: ('critical' | 'major' | 'minor')[] = [];
  if (c.critical > b.acceptCritical) out.push('critical');
  if (c.major >= b.rejectMajor) out.push('major');
  if (c.minor >= b.rejectMinor) out.push('minor');
  return out;
}

/**
 * ISO 2859-1: when the plan's sample size is at least the lot size, the whole lot is inspected (100 % inspection).
 * The accept/reject numbers of the band still apply.
 */
export function effectiveSampleSize(planSampleSize: number, lotQty: number): number {
  return Math.min(planSampleSize, lotQty);
}

/**
 * Measurement defects (spec §4.5(c)): each garment (piece) with at least one point of measure out of tolerance counts
 * as one defect, of the class the defect catalogue gives the measurement defect type (major by default).
 */
export function outOfTolerancePieces(
  rows: readonly { poLineId: string; pieceNo: number; withinTolerance: boolean }[],
): number {
  const bad = new Set<string>();
  for (const r of rows) if (!r.withinTolerance) bad.add(`${r.poLineId}:${r.pieceNo}`);
  return bad.size;
}
