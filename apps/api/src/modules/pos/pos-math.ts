import { Decimal } from '@enzi/domain-kernel';

/** Pure POS arithmetic (spec §6.7, §10.6, §10.9). Kept free of I/O so the rules are unit-tested on their own. */

export interface LineTax {
  taxable: Decimal;
  tax: Decimal;
  net: Decimal;
}

/**
 * Tax for a line at the list price. Retail prices include GST (B2C, OD-30), so the tax is carved out of the price:
 * taxable = net / (1 + (rate + cess) / 100). A tax-exclusive list adds the tax on top.
 */
export function lineTax(
  unitPrice: Decimal | string,
  qty: number,
  ratePct: Decimal | string,
  cessPct: Decimal | string,
  pricesIncludeTax: boolean,
): LineTax {
  const pct = Decimal.of(ratePct).add(cessPct);
  const value = Decimal.of(unitPrice).mul(qty);
  if (pricesIncludeTax) {
    const taxable = value.div(Decimal.of(1).add(pct.div(100))).round(2);
    return { taxable, tax: value.round(2).sub(taxable), net: value.round(2) };
  }
  const taxable = value.round(2);
  const tax = taxable.mul(pct).div(100).round(2);
  return { taxable, tax, net: taxable.add(tax) };
}

/** Intra-state B2C split of GST into CGST and SGST (§10.9). */
export function splitGst(tax: Decimal | string): { cgst: Decimal; sgst: Decimal } {
  const t = Decimal.of(tax);
  const cgst = t.div(2).round(2);
  return { cgst, sgst: t.sub(cgst) };
}

/** Cash rounding to the nearest ₹1 [ASM §6.7 "configurable to ₹1"]; applied only when cash is tendered. */
export function cashRounding(amount: Decimal | string, withCash: boolean, unit = 1): Decimal {
  if (!withCash) return Decimal.ZERO;
  const a = Decimal.of(amount);
  const rounded = a.div(unit).round(0).mul(unit);
  return rounded.sub(a);
}

/** Cash tendered against what is still due: amount applied to the bill and change given back. */
export function applyCash(
  tendered: Decimal | string,
  due: Decimal | string,
): { applied: Decimal; change: Decimal } {
  const t = Decimal.of(tendered);
  const d = Decimal.max(Decimal.of(due), Decimal.ZERO);
  const applied = Decimal.min(t, d);
  return { applied, change: t.sub(applied) };
}

/** Share of the original line for a partial return (value, tax, points share) rounded to paise. */
export function proRata(total: Decimal | string, part: number, whole: number): Decimal {
  if (whole === 0) return Decimal.ZERO;
  return Decimal.of(total).mul(part).div(whole).round(2);
}
