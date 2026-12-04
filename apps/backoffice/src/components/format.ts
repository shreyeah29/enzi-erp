/** Formatting helpers (spec §12.1 locale: INR with lakh separators for India, dates DD-MMM-YYYY). */

const LOCALE = 'en-IN';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Money from a decimal string or number. Amounts stay strings on the wire; this is display only. */
export function formatMoney(amount: string | number | null | undefined, currency = 'INR'): string {
  if (amount === null || amount === undefined || amount === '') return '';
  const n = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(n)) return String(amount);
  return new Intl.NumberFormat(currency === 'INR' ? LOCALE : 'en-SG', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);
}

/** A plain number with Indian digit grouping (1,00,000). */
export function formatNumber(value: string | number | null | undefined, maxFractionDigits = 8): string {
  if (value === null || value === undefined || value === '') return '';
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  return new Intl.NumberFormat(LOCALE, { maximumFractionDigits: maxFractionDigits }).format(n);
}

/** A business date `YYYY-MM-DD` (or an ISO timestamp) as DD-MMM-YYYY, e.g. 04-Dec-2026. */
export function formatDate(value: string | null | undefined): string {
  if (!value) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!m) return value;
  if (value.length > 10) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return value;
    return `${pad(d.getDate())}-${MONTHS[d.getMonth()]}-${d.getFullYear()}`;
  }
  return `${m[3]}-${MONTHS[Number(m[2]) - 1]}-${m[1]}`;
}

/** An ISO timestamp as DD-MMM-YYYY HH:mm in the browser's time zone. */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return `${formatDate(value)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Today as an ISO business date (YYYY-MM-DD) in local time. */
export function isoToday(now = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** `snake_case` or `dotted.code` to "Sentence case" for labels. */
export function humanize(value: string | null | undefined): string {
  if (!value) return '';
  const s = value.replace(/[_.]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

/** First 8 characters of a UUID, for dense grids. */
export const shortId = (id: string | null | undefined): string => (id ? id.slice(0, 8) : '');

const pad = (n: number) => String(n).padStart(2, '0');
