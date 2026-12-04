/**
 * Pure replenishment and allocation rules (spec §4.10 (b)-(c), DQ 9.1, 9.2, 6.5). No I/O, so the rules are unit-tested
 * on their own; the services feed them INV positions, norms and sales history.
 */

/** Store need (DQ 9.1): max − (on hand + in transit) when on hand + in transit ≤ min; otherwise 0. */
export function storeNeed(v: { onHand: number; inTransit: number; minQty: number; maxQty: number }): number {
  const position = v.onHand + v.inTransit;
  if (position > v.minQty) return 0;
  return Math.max(0, v.maxQty - position);
}

export interface Candidate {
  locationId: string;
  locationCode: string;
  need: number;
  /** Units of this SKU sold at the store in the ranking window. */
  unitsSold: number;
  /** Units of the SKU's style sold at the store in the window (fallback when SKU sales tie). */
  styleUnitsSold: number;
}

export interface Allocation extends Candidate {
  rank: number;
  proposed: number;
  /** Warehouse stock left before this store was served. */
  availableBefore: number;
}

/**
 * Rank stores for one SKU (DQ 9.2): units of the SKU sold in the window, highest first; ties fall back to units of
 * the style, then the store code (so the result is deterministic). Best seller = rank 1.
 */
export function rankStores<T extends Candidate>(candidates: T[]): (T & { rank: number })[] {
  return [...candidates]
    .sort(
      (a, b) =>
        b.unitsSold - a.unitsSold ||
        b.styleUnitsSold - a.styleUnitsSold ||
        a.locationCode.localeCompare(b.locationCode),
    )
    .map((c, i) => ({ ...c, rank: i + 1 }));
}

/**
 * Allocate one SKU's warehouse stock across store needs. When stock covers every need each store gets its need;
 * in a shortage stores are served in rank order, best seller first, until the stock runs out (DQ 9.2).
 * A proposal never exceeds the warehouse stock (§4.10 (c)).
 */
export function allocateSku(
  warehouseFree: number,
  candidates: Candidate[],
): { shortage: boolean; totalNeed: number; lines: Allocation[] } {
  const ranked = rankStores(candidates.filter((c) => c.need > 0));
  const totalNeed = ranked.reduce((s, c) => s + c.need, 0);
  let left = Math.max(0, warehouseFree);
  const shortage = totalNeed > left;
  const lines = ranked.map((c) => {
    const proposed = Math.min(c.need, left);
    const out = { ...c, proposed, availableBefore: left };
    left -= proposed;
    return out;
  });
  return { shortage, totalNeed, lines };
}

/**
 * Split total units over a size curve (DQ 6.5, OD-40 "size curve × total units"). Percentages are normalised to their
 * sum; the largest-remainder method makes the parts add up exactly to the total.
 */
export function splitByCurve(total: number, curve: { key: string; pct: number }[]): Map<string, number> {
  const sum = curve.reduce((s, c) => s + c.pct, 0);
  const out = new Map<string, number>();
  if (sum <= 0 || total <= 0) return out;
  const raw = curve.map((c, i) => {
    const exact = (total * c.pct) / sum;
    return { key: c.key, i, floor: Math.floor(exact), rem: exact - Math.floor(exact) };
  });
  let left = total - raw.reduce((s, r) => s + r.floor, 0);
  for (const r of [...raw].sort((a, b) => b.rem - a.rem || a.i - b.i)) {
    if (left <= 0) break;
    r.floor += 1;
    left -= 1;
  }
  for (const r of raw) if (r.floor > 0) out.set(r.key, (out.get(r.key) ?? 0) + r.floor);
  return out;
}
