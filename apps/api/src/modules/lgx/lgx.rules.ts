import { Decimal, StateMachine } from '@enzi/domain-kernel';

/** Pure LGX rules (spec §4.7, §5.11): lifecycle, mandatory documents, charge defaults and landed-cost allocation. */

export type ShipmentStatus =
  | 'planned'
  | 'booked'
  | 'departed'
  | 'arrived'
  | 'customs_cleared'
  | 'received'
  | 'costed'
  | 'closed'
  | 'cancelled';
export type ShipmentAction =
  'book' | 'depart' | 'arrive' | 'clear' | 'receive' | 'finalise' | 'close' | 'cancel';

/** Shipment lifecycle (§5.11.1). */
export const shipmentLifecycle = new StateMachine<ShipmentStatus, ShipmentAction>('Shipment', {
  book: { from: ['planned'], to: 'booked' },
  depart: { from: ['booked'], to: 'departed' },
  arrive: { from: ['departed'], to: 'arrived' },
  clear: { from: ['arrived'], to: 'customs_cleared' },
  receive: { from: ['customs_cleared'], to: 'received' },
  finalise: { from: ['received'], to: 'costed' },
  close: { from: ['costed'], to: 'closed' },
  cancel: { from: ['planned', 'booked'], to: 'cancelled' },
});

/** Lines may change only before the goods leave the factory. */
export const EDITABLE: ShipmentStatus[] = ['planned', 'booked'];

/** The seven shipment documents [OWN DQ 5.5]; all are mandatory for customs clearance (AC-18). */
export const DOC_TYPES = [
  'commercial_invoice',
  'packing_list',
  'bl_awb',
  'certificate_of_origin',
  'bill_of_entry',
  'insurance_certificate',
  'inspection_certificate',
] as const;
export type DocType = (typeof DOC_TYPES)[number];

export function missingDocuments(present: string[]): DocType[] {
  const have = new Set(present);
  return DOC_TYPES.filter((d) => !have.has(d));
}

export type DiscrepancyStatus = 'open' | 'claimed' | 'settled' | 'written_off' | 'supplier_credit';
export type DiscrepancyAction = 'claim' | 'settle' | 'write_off' | 'supplier_credit';

/** A discrepancy closes only with a resolution: claim settled, written off with approval, or supplier credit (§4.7 (c)). */
export const discrepancyLifecycle = new StateMachine<DiscrepancyStatus, DiscrepancyAction>('Discrepancy', {
  claim: { from: ['open'], to: 'claimed' },
  settle: { from: ['claimed'], to: 'settled' },
  write_off: { from: ['open', 'claimed'], to: 'written_off' },
  supplier_credit: { from: ['open', 'claimed'], to: 'supplier_credit' },
});
export const OPEN_DISCREPANCY: DiscrepancyStatus[] = ['open', 'claimed'];

export const CHARGE_TYPES = [
  'freight',
  'insurance',
  'clearance',
  'duty_bcd',
  'duty_sws',
  'import_igst',
  'other',
] as const;
export type ChargeType = (typeof CHARGE_TYPES)[number];
export type AllocationBasis = 'weight' | 'value' | 'qty';

/** Freight by weight, duty by value, others by value (default) [OWN DQ 5.6]. */
export function defaultBasis(t: ChargeType): AllocationBasis {
  return t === 'freight' ? 'weight' : 'value';
}

/**
 * Who pays: freight SG (the buyer), duty IN (the importer) [OWN DQ 5.3]. Insurance and clearance are open in DQ 5.3;
 * [ASM OD] they default to the importer, and the user can change the payer per charge.
 */
export function defaultPayer(t: ChargeType, s: { buyer: string; importer: string }): string {
  return t === 'freight' ? s.buyer : s.importer;
}

/** [ASM OD-31] import IGST is recoverable and stays out of landed cost; customs duty is in cost. */
export function defaultRecoverable(t: ChargeType): boolean {
  return t === 'import_igst';
}

/**
 * Charge types that must be entered (or explicitly waived) before landed cost can be finalised (§4.7 (c)). Duty
 * charges come from the customs entry. [ASM] freight, insurance and clearance are always expected.
 */
export const EXPECTED_CHARGES: ChargeType[] = ['freight', 'insurance', 'clearance'];

export interface ChargeLike {
  charge_type: string;
  status: string;
}
export function finaliseBlockers(charges: ChargeLike[]): { estimated: number; missing: string[] } {
  const estimated = charges.filter((c) => c.status === 'estimated').length;
  const covered = new Set(charges.filter((c) => c.status !== 'estimated').map((c) => c.charge_type));
  return { estimated, missing: EXPECTED_CHARGES.filter((t) => !covered.has(t)) };
}

export interface AllocLine {
  id: string;
  qty: Decimal;
  weightKg: Decimal | null;
  value: Decimal;
}

/** The basis value of one line for a basis. Weight is required for weight allocation. */
export function basisValue(l: AllocLine, basis: AllocationBasis): Decimal | null {
  if (basis === 'weight') return l.weightKg;
  if (basis === 'value') return l.value;
  return l.qty;
}

/**
 * Allocate an amount (functional currency, 2 dp) across lines by a basis with the largest-remainder method, so that
 * Σ allocations = amount exactly (AC-20). Throws a descriptive error when a basis value is missing or all are zero.
 */
export function allocateCharge(
  amount: Decimal,
  lines: AllocLine[],
  basis: AllocationBasis,
): { lineId: string; basisValue: Decimal; amount: Decimal }[] {
  if (!lines.length) throw new AllocationError('LGX_NO_LINES', 'The shipment has no lines');
  const values = lines.map((l) => basisValue(l, basis));
  if (values.some((v) => v === null))
    throw new AllocationError(
      'LGX_WEIGHT_MISSING',
      'Every line needs a gross weight to allocate by weight (enter it or set the SKU weight)',
    );
  const ws = values as Decimal[];
  if (Decimal.sum(ws).isZero())
    throw new AllocationError('LGX_BASIS_ZERO', `The ${basis} basis is zero for every line`);
  const parts = amount.allocate(ws, 2);
  return lines.map((l, i) => ({ lineId: l.id, basisValue: ws[i]!, amount: parts[i]! }));
}

export class AllocationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Cost-plus transfer price per unit [ASM OD-07]: cost × (1 + markup %), 4 dp. */
export function costPlus(unitCost: Decimal, markupPct: Decimal | string): Decimal {
  return unitCost.mul(Decimal.of(1).add(Decimal.of(markupPct).div(100))).round(4);
}

/** Receipt differences per line (§6.4): short and excess against shipped, damaged as reported. */
export function receiptDifferences(l: { shipped: number; received: number; damaged: number }) {
  const out: { type: 'short' | 'excess' | 'damaged'; qty: number }[] = [];
  if (l.received < l.shipped) out.push({ type: 'short', qty: l.shipped - l.received });
  if (l.received > l.shipped) out.push({ type: 'excess', qty: l.received - l.shipped });
  if (l.damaged > 0) out.push({ type: 'damaged', qty: l.damaged });
  return out;
}

/** Today in India (YYYY-MM-DD); LGX dates are importer dates. */
export function todayIst(now = Date.now()): string {
  return new Date(now + 5.5 * 3600_000).toISOString().slice(0, 10);
}
