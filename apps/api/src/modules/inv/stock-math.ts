import { Decimal } from '@enzi/domain-kernel';

/** Pure stock arithmetic (spec §4.8). Kept free of I/O so the rules are unit-tested on their own. */

export const STOCK_STATUSES = ['available', 'quarantine', 'damaged', 'in_transit'] as const;
export type StockStatus = (typeof STOCK_STATUSES)[number];

export const MOVEMENT_TYPES = [
  'import_in_transit',
  'ownership_transfer_out',
  'ownership_transfer_in',
  'import_receipt',
  'qc_release',
  'qc_reject',
  'putaway',
  'issue_to_factory',
  'material_purchase_receipt',
  'consumption_at_factory',
  'transfer_dispatch',
  'transfer_receipt',
  'transfer_variance',
  'sale',
  'online_dispatch',
  'sale_return',
  'return_inspection',
  'rto_receipt',
  'return_to_supplier',
  'adjustment_gain',
  'adjustment_loss',
  'count_variance',
  'status_change',
] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

/**
 * Weighted-average cost after a movement [ASM OD-45]. A positive movement that carries its own unit cost (a valued
 * receipt) re-weights the average; every other movement is valued at the current average. The basis is the
 * entity's total quantity of the item, so paired moves (dispatch / receipt, status changes) net to zero.
 */
export function applyCost(
  current: { avg: Decimal; basis: Decimal },
  qty: Decimal,
  unitCost: Decimal | null,
): { avg: Decimal; basis: Decimal; unitCost: Decimal; value: Decimal } {
  let avg = current.avg;
  let used = current.avg;
  if (unitCost && qty.gt(0)) {
    const base = current.basis.gt(0) ? current.basis : Decimal.of(0);
    const total = base.add(qty);
    avg = base.mul(current.avg).add(qty.mul(unitCost)).div(total).round(4);
    used = unitCost;
  }
  return { avg, basis: current.basis.add(qty), unitCost: used, value: qty.mul(used).round(4) };
}

/**
 * Landed-cost revaluation (spec §6.4, §5.10.4 `landed_cost_revaluation`). The charge for `qtyAffected` units is split:
 * the share for units still on hand raises the average; the share for units already sold goes to COGS.
 */
export function revalue(
  current: { avg: Decimal; basis: Decimal },
  amount: Decimal,
  qtyAffected: Decimal,
): { avg: Decimal; toStock: Decimal; toCogs: Decimal } {
  const onHand = current.basis.gt(0) ? Decimal.min(current.basis, qtyAffected) : Decimal.of(0);
  const toStock = amount.mul(onHand).div(qtyAffected).round(4);
  const toCogs = amount.sub(toStock);
  const avg = onHand.gt(0)
    ? current.avg.mul(current.basis).add(toStock).div(current.basis).round(4)
    : current.avg;
  return { avg, toStock, toCogs };
}

/** Online availability (AC-34): free stock at online-fulfilment locations minus the buffer, floored at 0. */
export function onlineAvailable(free: number, buffer: number): number {
  return Math.max(0, Math.floor(free) - buffer);
}

/** Greedy split of a reservation across bins: biggest free quantity first. Throws when stock is short. */
export function allocate(
  rows: { id: string; free: number }[],
  qty: number,
): { id: string; qty: number }[] | null {
  const total = rows.reduce((s, r) => s + Math.max(0, r.free), 0);
  if (total < qty) return null;
  const out: { id: string; qty: number }[] = [];
  let left = qty;
  for (const r of [...rows].sort((a, b) => b.free - a.free || a.id.localeCompare(b.id))) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, r.free));
    if (take > 0) {
      out.push({ id: r.id, qty: take });
      left -= take;
    }
  }
  return out;
}
