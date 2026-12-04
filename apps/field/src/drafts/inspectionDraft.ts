import type { DefectClass, DefectIn, InspectionDetail, PieceIn, SubmitIn } from '../api/types.js';

/**
 * Offline inspection draft (spec §4.5(b) "Drafts work offline; results are submitted when online"). The whole
 * capture lives on the device in localStorage, is saved on every change and is sent in one submit call, which
 * accepts the complete draft. Photos are not part of this record: see photoQueue.ts.
 */
export interface MeasurementSheet {
  poLineId: string;
  /** Points of measure (rows of the grid). */
  poms: string[];
  /** Number of pieces measured (columns). */
  pieces: number;
  /** Measured value in cm keyed `${pieceNo}|${pomCode}`. */
  values: Record<string, string>;
}

export interface InspectionDraft {
  version: 1;
  inspectionId: string;
  updatedAt: string;
  sampleInspected: number | null;
  /** Defect tally keyed `${defectCode}|${defectClass}`. */
  tally: Record<string, number>;
  sheets: MeasurementSheet[];
  notes: string;
  /** Idempotency-Key of the pending submit; kept until the submit succeeds so a retry reuses it. */
  submitKey?: string;
}

const PREFIX = 'enzi.field.inspection-draft.';

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function loadDraft(inspectionId: string): InspectionDraft | null {
  try {
    const raw = storage()?.getItem(PREFIX + inspectionId);
    if (!raw) return null;
    const d = JSON.parse(raw) as InspectionDraft;
    return d && d.version === 1 && d.inspectionId === inspectionId ? d : null;
  } catch {
    return null;
  }
}

/** Returns false when the device refused to store the draft (quota or private mode). */
export function saveDraft(d: InspectionDraft): boolean {
  try {
    storage()?.setItem(
      PREFIX + d.inspectionId,
      JSON.stringify({ ...d, updatedAt: new Date().toISOString() }),
    );
    return true;
  } catch {
    return false;
  }
}

export function clearDraft(inspectionId: string): void {
  try {
    storage()?.removeItem(PREFIX + inspectionId);
  } catch {
    // ignore
  }
}

/** Ids of inspections with a draft saved on this device. */
export function draftIds(): Set<string> {
  const out = new Set<string>();
  const s = storage();
  if (!s) return out;
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k?.startsWith(PREFIX)) out.add(k.slice(PREFIX.length));
  }
  return out;
}

export const tallyKey = (code: string, cls: DefectClass) => `${code}|${cls}`;
export const cellKey = (pieceNo: number, pom: string) => `${pieceNo}|${pom}`;

/** A new draft, seeded from what the server already holds for the inspection. */
export function draftFromDetail(d: InspectionDetail): InspectionDraft {
  const tally: Record<string, number> = {};
  for (const r of d.defects) {
    const k = tallyKey(r.defectCode, r.defectClass);
    tally[k] = (tally[k] ?? 0) + r.qty;
  }
  const sheets: MeasurementSheet[] = d.lots
    .filter((l) => l.styleId && l.sizeId)
    .map((l) => {
      const rows = d.measurements.filter((m) => m.poLineId === l.poLineId);
      const values: Record<string, string> = {};
      for (const m of rows) values[cellKey(m.pieceNo, m.pomCode)] = String(Number(m.measuredCm));
      return {
        poLineId: l.poLineId,
        poms: [...new Set(rows.map((m) => m.pomCode))],
        pieces: rows.reduce((n, m) => Math.max(n, m.pieceNo), 0),
        values,
      };
    });
  return {
    version: 1,
    inspectionId: d.id,
    updatedAt: new Date().toISOString(),
    sampleInspected: d.sampleInspected ?? d.sampleSize,
    tally,
    sheets,
    notes: d.notes ?? '',
  };
}

export function draftDefects(d: InspectionDraft): DefectIn[] {
  return Object.entries(d.tally)
    .filter(([, qty]) => qty > 0)
    .map(([k, qty]) => {
      const [defectCode, defectClass] = k.split('|') as [string, DefectClass];
      return { defectCode, defectClass, qty };
    });
}

/** Pieces with at least one measured value; blank cells are not sent. */
export function draftPieces(d: InspectionDraft): PieceIn[] {
  const out: PieceIn[] = [];
  for (const s of d.sheets) {
    for (let p = 1; p <= s.pieces; p++) {
      const values = s.poms
        .map((pomCode) => ({ pomCode, measuredCm: (s.values[cellKey(p, pomCode)] ?? '').trim() }))
        .filter((v) => v.measuredCm !== '');
      if (values.length) out.push({ poLineId: s.poLineId, pieceNo: p, values });
    }
  }
  return out;
}

export function classTotals(d: InspectionDraft): Record<DefectClass, number> {
  const t: Record<DefectClass, number> = { critical: 0, major: 0, minor: 0 };
  for (const x of draftDefects(d)) t[x.defectClass] += x.qty;
  return t;
}

/** The whole draft as the submit body (spec §8.2 Field QA submit). */
export function submitBody(d: InspectionDraft): SubmitIn {
  const body: SubmitIn = { defects: draftDefects(d), pieces: draftPieces(d) };
  if (d.sampleInspected) body.sampleInspected = d.sampleInspected;
  if (d.notes.trim()) body.notes = d.notes.trim();
  return body;
}

/**
 * Result preview from the manual tally, using the same rule the API applies at submit (apps/api qa/sampling.ts
 * computeResult). Measurement defects are added by the server from the grid, so this is only a preview.
 */
export function previewFailedClasses(
  counts: Record<DefectClass, number>,
  limits: { acceptCritical: number; rejectMajor: number; rejectMinor: number },
): DefectClass[] {
  const out: DefectClass[] = [];
  if (counts.critical > limits.acceptCritical) out.push('critical');
  if (counts.major >= limits.rejectMajor) out.push('major');
  if (counts.minor >= limits.rejectMinor) out.push('minor');
  return out;
}
