// Field checks shared by the loaders. Each returns an error message or null. They mirror the API's own input rules,
// so a dry run reports problems before anything is written; the API re-checks everything on load.

export const CODE = /^[A-Z0-9][A-Z0-9_-]*$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const DECIMAL = /^\d+(\.\d+)?$/;

export function code(v, name, max) {
  if (!CODE.test(v)) return `${name} "${v}" must be upper-case letters, digits, - or _`;
  if (v.length > max) return `${name} "${v}" is longer than ${max}`;
  return null;
}

export function date(v, name) {
  if (!DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)))
    return `${name} "${v}" is not a YYYY-MM-DD date`;
  return null;
}

export function decimal(v, name, { positive = false, maxDp = 4 } = {}) {
  if (!DECIMAL.test(v)) return `${name} "${v}" is not a non-negative number`;
  const dp = v.split('.')[1]?.length ?? 0;
  if (dp > maxDp) return `${name} "${v}" has more than ${maxDp} decimal places`;
  if (positive && Number(v) <= 0) return `${name} must be greater than 0`;
  return null;
}

export function wholeNumber(v, name) {
  if (!/^\d+$/.test(v) || Number(v) <= 0) return `${name} "${v}" must be a whole number greater than 0`;
  return null;
}

export function oneOf(v, name, values) {
  return values.includes(v) ? null : `${name} "${v}" must be one of ${values.join(', ')}`;
}

/** Every record of a unit must agree on these header columns (for example one PO header over many lines). */
export function sameAcross(unit, columns) {
  const errs = [];
  const first = unit.records[0].data;
  for (const r of unit.records.slice(1))
    for (const c of columns)
      if ((r.data[c] ?? '') !== (first[c] ?? ''))
        errs.push(
          `line ${r.line}: ${c} "${r.data[c]}" differs from line ${unit.records[0].line} ("${first[c]}")`,
        );
  return errs;
}

/** Collect non-null messages. */
export const errs = (...xs) => xs.flat().filter(Boolean);

/** Decimal arithmetic on strings with up to 4 places, in integer ten-thousandths (no float drift in reports). */
export const toUnits = (v) => {
  const [i, f = ''] = String(v ?? '0')
    .replace(/^-/, '')
    .split('.');
  const n = BigInt(i || '0') * 10000n + BigInt((f + '0000').slice(0, 4));
  return String(v).startsWith('-') ? -n : n;
};
export const fromUnits = (n) => {
  const neg = n < 0n;
  const a = neg ? -n : n;
  return `${neg ? '-' : ''}${a / 10000n}.${String(a % 10000n).padStart(4, '0')}`;
};
/** qty × price in ten-thousandths, rounded half-up to 4 places. */
export const mulUnits = (qty, price) => {
  const p = toUnits(qty) * toUnits(price);
  return (p + 5000n) / 10000n;
};
