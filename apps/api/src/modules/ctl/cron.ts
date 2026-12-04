/**
 * Five-field cron expressions ("minute hour day-of-month month day-of-week") for report schedules (spec §5.21
 * `ctl.report_schedule.cron`). Supports `*`, numbers, lists, ranges and steps; day-of-week 0-7 (0 and 7 are Sunday).
 * When both day fields are restricted, a day matches either (standard cron semantics).
 */
export interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const FIELDS: [string, number, number][] = [
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['day of month', 1, 31],
  ['month', 1, 12],
  ['day of week', 0, 7],
];

function field(src: string, [name, lo, hi]: [string, number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of src.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`Invalid cron ${name}: "${part}"`);
    const step = m[4] ? Number(m[4]) : 1;
    let a = lo;
    let b = hi;
    if (m[1] !== '*') {
      a = Number(m[2]);
      b = m[3] !== undefined ? Number(m[3]) : m[4] ? hi : a;
    }
    if (step < 1 || a < lo || b > hi || a > b) throw new Error(`Invalid cron ${name}: "${part}"`);
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('A cron expression has five fields: minute hour day month weekday');
  const [mi, h, dom, mo, dow] = parts.map((p, i) => field(p, FIELDS[i]!));
  if (dow!.has(7)) dow!.add(0);
  return {
    minute: mi!,
    hour: h!,
    dom: dom!,
    month: mo!,
    dow: dow!,
    domAny: parts[2] === '*',
    dowAny: parts[4] === '*',
  };
}

function dayMatches(c: Cron, d: { dom: number; month: number; dow: number }): boolean {
  if (!c.month.has(d.month)) return false;
  const domOk = c.dom.has(d.dom);
  const dowOk = c.dow.has(d.dow);
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}

/** Offset of a time zone from UTC in minutes at an instant (IST = +330). */
export function tzOffsetMinutes(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * The latest slot of the expression at or before `at` and strictly after `after`, or null. Wall times are read in
 * `timeZone`; its offset at `at` is used for the whole search (report time zones have no DST: Asia/Kolkata).
 */
export function previousSlot(c: Cron, timeZone: string, at: Date, after: Date): Date | null {
  const off = tzOffsetMinutes(timeZone, at) * 60_000;
  const wallNow = new Date(Math.floor(at.getTime() / 60_000) * 60_000 + off);
  for (let back = 0; back <= 400; back++) {
    const day = new Date(
      Date.UTC(wallNow.getUTCFullYear(), wallNow.getUTCMonth(), wallNow.getUTCDate() - back),
    );
    if (day.getTime() - off + 86_400_000 <= after.getTime()) return null;
    if (!dayMatches(c, { dom: day.getUTCDate(), month: day.getUTCMonth() + 1, dow: day.getUTCDay() }))
      continue;
    const maxH = back === 0 ? wallNow.getUTCHours() : 23;
    for (let h = maxH; h >= 0; h--) {
      if (!c.hour.has(h)) continue;
      const maxM = back === 0 && h === maxH ? wallNow.getUTCMinutes() : 59;
      for (let m = maxM; m >= 0; m--) {
        if (!c.minute.has(m)) continue;
        const t = new Date(day.getTime() + (h * 60 + m) * 60_000 - off);
        return t.getTime() > after.getTime() ? t : null;
      }
    }
  }
  return null;
}
