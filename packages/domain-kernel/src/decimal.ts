/**
 * Exact fixed-point decimal arithmetic for money and quantities (spec §5.1: numeric(18,4), never floating point).
 * Values are held as bigint scaled by 10^SCALE. Postgres numeric values arrive as strings and go in unchanged.
 */
const SCALE = 8;
const FACTOR = 10n ** BigInt(SCALE);

export class Decimal {
  private constructor(private readonly units: bigint) {}

  static readonly ZERO = new Decimal(0n);

  static of(value: string | number | bigint | Decimal): Decimal {
    if (value instanceof Decimal) return value;
    if (typeof value === 'bigint') return new Decimal(value * FACTOR);
    const s = typeof value === 'number' ? numberToString(value) : value.trim();
    const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(s);
    if (!m || (m[2] === '' && (m[3] ?? '') === '')) throw new Error(`Not a decimal: "${s}"`);
    const frac = (m[3] ?? '').padEnd(SCALE + 1, '0');
    let units = BigInt(m[2] || '0') * FACTOR + BigInt(frac.slice(0, SCALE));
    if (Number(frac[SCALE]) >= 5) units += 1n; // half-up beyond internal precision
    return new Decimal(m[1] === '-' ? -units : units);
  }

  add(o: Decimal | string | number): Decimal {
    return new Decimal(this.units + Decimal.of(o).units);
  }
  sub(o: Decimal | string | number): Decimal {
    return new Decimal(this.units - Decimal.of(o).units);
  }
  mul(o: Decimal | string | number): Decimal {
    return new Decimal(divRound(this.units * Decimal.of(o).units, FACTOR));
  }
  div(o: Decimal | string | number): Decimal {
    const d = Decimal.of(o).units;
    if (d === 0n) throw new Error('Division by zero');
    return new Decimal(divRound(this.units * FACTOR, d));
  }
  neg(): Decimal {
    return new Decimal(-this.units);
  }
  abs(): Decimal {
    return this.units < 0n ? this.neg() : this;
  }

  /** Round half away from zero to `dp` decimal places. */
  round(dp: number): Decimal {
    const f = 10n ** BigInt(SCALE - dp);
    return new Decimal(divRound(this.units, f) * f);
  }
  /** Round down (towards minus infinity) to `dp` places. */
  floor(dp = 0): Decimal {
    const f = 10n ** BigInt(SCALE - dp);
    let q = this.units / f;
    if (this.units < 0n && this.units % f !== 0n) q -= 1n;
    return new Decimal(q * f);
  }

  cmp(o: Decimal | string | number): -1 | 0 | 1 {
    const b = Decimal.of(o).units;
    return this.units < b ? -1 : this.units > b ? 1 : 0;
  }
  eq(o: Decimal | string | number): boolean {
    return this.cmp(o) === 0;
  }
  gt(o: Decimal | string | number): boolean {
    return this.cmp(o) > 0;
  }
  gte(o: Decimal | string | number): boolean {
    return this.cmp(o) >= 0;
  }
  lt(o: Decimal | string | number): boolean {
    return this.cmp(o) < 0;
  }
  lte(o: Decimal | string | number): boolean {
    return this.cmp(o) <= 0;
  }
  isZero(): boolean {
    return this.units === 0n;
  }
  isNegative(): boolean {
    return this.units < 0n;
  }

  static sum(values: Iterable<Decimal | string | number>): Decimal {
    let t = Decimal.ZERO;
    for (const v of values) t = t.add(v);
    return t;
  }
  static max(a: Decimal, b: Decimal): Decimal {
    return a.gte(b) ? a : b;
  }
  static min(a: Decimal, b: Decimal): Decimal {
    return a.lte(b) ? a : b;
  }

  /** Fixed number of decimal places, e.g. toFixed(4) for numeric(18,4) columns. */
  toFixed(dp: number): string {
    const r = this.round(dp).units;
    const neg = r < 0n;
    const abs = neg ? -r : r;
    const int = abs / FACTOR;
    const frac = (abs % FACTOR).toString().padStart(SCALE, '0').slice(0, dp);
    return `${neg && abs !== 0n ? '-' : ''}${int}${dp > 0 ? '.' + frac : ''}`;
  }
  toString(): string {
    const s = this.toFixed(SCALE);
    return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
  }
  toNumber(): number {
    return Number(this.toString());
  }
  toJSON(): string {
    return this.toString();
  }

  /**
   * Split `this` across weights so the parts sum exactly to the total (largest-remainder method, `dp` places).
   * Used for landed-cost and discount apportionment (spec AC-20: Σ allocations = charges).
   */
  allocate(weights: (Decimal | string | number)[], dp: number): Decimal[] {
    const ws = weights.map((w) => Decimal.of(w));
    const total = Decimal.sum(ws);
    if (total.isZero()) throw new Error('Cannot allocate over zero total weight');
    const unit = 10n ** BigInt(SCALE - dp);
    const amountUnits = this.round(dp).units / unit;
    const raw = ws.map((w) => (amountUnits * w.units * FACTOR) / total.units); // scaled by FACTOR
    const base = raw.map((r) => r / FACTOR);
    let remainder = amountUnits - base.reduce((a, b) => a + b, 0n);
    const order = raw
      .map((r, i) => ({ i, frac: r % FACTOR }))
      .sort((a, b) => (b.frac > a.frac ? 1 : b.frac < a.frac ? -1 : a.i - b.i));
    const step = remainder >= 0n ? 1n : -1n;
    for (let k = 0; remainder !== 0n; k = (k + 1) % order.length) {
      base[order[k]!.i]! += step;
      remainder -= step;
    }
    return base.map((b) => new Decimal(b * unit));
  }
}

function divRound(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  if (r === 0n) return q;
  const twice = (r < 0n ? -r : r) * 2n;
  const bAbs = b < 0n ? -b : b;
  if (twice >= bAbs) return a < 0n !== b < 0n ? q - 1n : q + 1n;
  return q;
}

function numberToString(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`Not a finite number: ${n}`);
  return n
    .toFixed(SCALE + 1)
    .replace(/0+$/, '')
    .replace(/\.$/, '');
}

export const dec = Decimal.of;
