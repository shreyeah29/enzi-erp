/** Date helpers for CTL. Business dates are IST calendar dates (YYYY-MM-DD); IST has no DST. */
const IST_MS = 5.5 * 3600_000;

export const istDate = (at: Date = new Date()): string =>
  new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const monthStart = (date: string): string => `${date.slice(0, 8)}01`;

/** The calendar month before the month of `date`: [first day, last day]. */
export function previousMonth(date: string): [string, string] {
  const first = monthStart(date);
  const last = addDays(first, -1);
  return [monthStart(last), last];
}
