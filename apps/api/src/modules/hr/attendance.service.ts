import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { EmployeeService, type EmployeeRow } from './employee.service.js';
import type * as S from './hr.schemas.js';
import { shiftMinutes, type ShiftRow } from './roster.service.js';

type Direction = 'in' | 'out';
type Method = 'biometric' | 'app' | 'manual';
type Source = 'field' | 'store' | 'device_import' | 'hr' | 'correction';
export type DayStatus = 'present' | 'absent' | 'weekly_off' | 'holiday' | 'incomplete';

interface PunchRow {
  id: string;
  employee_id: string;
  punched_at: Date;
  direction: Direction;
  method: Method;
  source: Source;
  location_id: string | null;
  is_superseded: boolean;
}

export interface DayInput {
  workDate: string;
  punches: { at: Date; direction: Direction }[];
  isHoliday: boolean;
  isWeeklyOff: boolean;
  /** Planned shift minutes, or null when no shift is rostered. */
  plannedMinutes: number | null;
}

export interface DayResult {
  firstIn: Date | null;
  lastOut: Date | null;
  workedMinutes: number;
  overtimeMinutes: number;
  status: DayStatus;
}

const MAX_RANGE_DAYS = 62;

/** Calendar helpers on 'YYYY-MM-DD' strings. */
export function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
export function monthBounds(month: string): { from: string; to: string; days: number } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const from = `${month}-01`;
  const end = new Date(Date.UTC(y, m, 0));
  return { from, to: end.toISOString().slice(0, 10), days: end.getUTCDate() };
}
const dayOfWeek = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();

/**
 * One day's attendance from its effective punches (pure; unit-tested). Punches are paired in time order: an `in` opens
 * a span (a second `in` while open is ignored), an `out` closes it. Any unmatched punch makes the day `incomplete` so HR
 * corrects it. A day with no punches is a holiday, a weekly off or absent. [ASM OD-43] Overtime is the time worked above
 * the rostered shift (on a weekly off or holiday, all time worked); without a rostered shift no overtime is derived.
 */
export function deriveDay(d: DayInput): DayResult {
  const ps = [...d.punches].sort((a, b) => a.at.getTime() - b.at.getTime());
  if (!ps.length)
    return {
      firstIn: null,
      lastOut: null,
      workedMinutes: 0,
      overtimeMinutes: 0,
      status: d.isHoliday ? 'holiday' : d.isWeeklyOff ? 'weekly_off' : 'absent',
    };
  let open: Date | null = null;
  let ms = 0;
  let unmatched = false;
  for (const p of ps) {
    if (p.direction === 'in') {
      if (!open) open = p.at;
    } else if (open) {
      ms += p.at.getTime() - open.getTime();
      open = null;
    } else unmatched = true;
  }
  if (open) unmatched = true;
  const firstIn = ps.find((p) => p.direction === 'in')?.at ?? null;
  const lastOut = [...ps].reverse().find((p) => p.direction === 'out')?.at ?? null;
  const workedMinutes = Math.floor(ms / 60_000);
  const status: DayStatus = unmatched ? 'incomplete' : 'present';
  let overtimeMinutes = 0;
  if (status === 'present' && d.plannedMinutes !== null) {
    const planned = d.isHoliday || d.isWeeklyOff ? 0 : d.plannedMinutes;
    overtimeMinutes = Math.max(0, workedMinutes - planned);
  }
  return { firstIn, lastOut, workedMinutes, overtimeMinutes, status };
}

/**
 * Attendance (spec §4.17, §5.20; DQ 10.4, 10.8; OD-43 default "biometric import + app + manual; policy tables").
 * Punches arrive from the Field app, the Store PWA (method `app`), a biometric device import and HR manual entry. A punch
 * is never deleted: an HR correction supersedes it and adds the corrected punch, and the correction row keeps both
 * times (AC-46). Attendance days are derived from effective punches, the roster and holidays, in the employing entity's
 * time zone. Days in a month whose payroll inputs are locked cannot change.
 */
@Injectable()
export class AttendanceService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(EmployeeService) private readonly employees: EmployeeService,
  ) {}

  // ---------- helpers ----------

  private async tz(e: EmployeeRow): Promise<string> {
    return (await this.org.legalEntity(e.legal_entity_id)).timezone;
  }

  private async workDate(at: Date | string, tz: string): Promise<string> {
    const r = await this.db.one<{ d: string }>(`SELECT ($1::timestamptz AT TIME ZONE $2)::date AS d`, [
      at,
      tz,
    ]);
    return r!.d;
  }

  private async today(tz: string): Promise<string> {
    const r = await this.db.one<{ d: string }>(`SELECT (now() AT TIME ZONE $1)::date AS d`, [tz]);
    return r!.d;
  }

  /** Days of a month whose payroll inputs are locked are frozen (the export must match attendance). */
  async assertOpen(e: EmployeeRow, workDate: string) {
    const p = await this.db.one<{ status: string }>(
      `SELECT status FROM hr.payroll_period WHERE legal_entity_id = $1 AND period_month = date_trunc('month', $2::date)::date`,
      [e.legal_entity_id, workDate],
    );
    if (p && p.status !== 'open')
      throw AppError.rule(
        'HR_PAYROLL_LOCKED',
        `Payroll inputs for ${workDate.slice(0, 7)} are locked (${p.status}); attendance for that month cannot change`,
        { workDate, status: p.status },
      );
  }

  private async assertCanManage(permission: string, e: EmployeeRow) {
    await this.access.assert(permission, { legalEntityId: e.legal_entity_id, locationId: e.location_id });
  }

  private async insertPunch(
    e: EmployeeRow,
    v: {
      punchedAt: Date | string;
      direction: Direction;
      method: Method;
      source: Source;
      locationId?: string | null;
      geoLat?: number;
      geoLng?: number;
      deviceRef?: string | null;
      note?: string | null;
    },
  ): Promise<PunchRow> {
    const dup = await this.db.one(
      `SELECT 1 FROM hr.attendance_punch WHERE employee_id = $1 AND punched_at = $2 AND direction = $3 AND NOT is_superseded`,
      [e.id, v.punchedAt, v.direction],
    );
    if (dup) throw AppError.conflict('HR_PUNCH_DUPLICATE', 'The same punch is already recorded');
    return insertRow<PunchRow>(this.db, 'hr.attendance_punch', { employeeId: e.id, ...v });
  }

  // ---------- punches ----------

  private async assertLocationOf(e: EmployeeRow, locationId: string | null | undefined) {
    if (!locationId) return;
    const loc = await this.org.location(locationId);
    if (loc.legalEntityId !== e.legal_entity_id)
      throw AppError.rule('HR_LOCATION_ENTITY_MISMATCH', 'The location belongs to another legal entity');
  }

  /**
   * Self punch, timed by the server. `field`: ENZI Field check-in with optional location and GPS. `store`: the Store
   * PWA at a store or warehouse; the user must hold a role at that location.
   */
  async selfPunch(v: z.infer<typeof S.SelfPunchIn>, source: 'field' | 'store') {
    return this.db.tx(async () => {
      const e = await this.employees.me();
      if (e.status !== 'active')
        throw AppError.rule('HR_EMPLOYEE_INACTIVE', 'Your employee record is inactive');
      await this.assertLocationOf(e, v.locationId);
      if (source === 'store' && !(await this.access.can('hr.self.use', { locationId: v.locationId })))
        throw AppError.forbidden('HR_NOT_AT_LOCATION', 'You have no role at this location');
      const now = (await this.db.one<{ t: Date }>(`SELECT now() AS t`))!.t;
      const tz = await this.tz(e);
      const day = await this.workDate(now, tz);
      await this.assertOpen(e, day);
      const p = await this.insertPunch(e, {
        punchedAt: now,
        direction: v.direction,
        method: 'app',
        source,
        locationId: v.locationId ?? null,
        geoLat: v.geoLat,
        geoLng: v.geoLng,
        deviceRef: v.deviceRef ?? null,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.attendance_punch',
        subjectId: p.id,
        after: p,
      });
      const days = await this.deriveRange(e, day, day);
      return { punch: toApi(p), day: days[0] ?? null };
    });
  }

  /** HR manual punch (method `manual`). */
  async manualPunch(v: z.infer<typeof S.ManualPunchIn>) {
    return this.db.tx(async () => {
      const e = await this.employees.byId(v.employeeId);
      await this.assertCanManage('hr.attendance.manage', e);
      await this.assertLocationOf(e, v.locationId);
      const day = await this.workDate(v.punchedAt, await this.tz(e));
      await this.assertOpen(e, day);
      const p = await this.insertPunch(e, {
        punchedAt: v.punchedAt,
        direction: v.direction,
        method: 'manual',
        source: 'hr',
        locationId: v.locationId ?? null,
        note: v.note,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.attendance_punch',
        subjectId: p.id,
        after: p,
      });
      const days = await this.deriveRange(e, day, day);
      return { punch: toApi(p), day: days[0] ?? null };
    });
  }

  /**
   * Biometric device import (I10, method `biometric`). Rows already imported are skipped, unknown employee numbers and
   * rows in locked payroll months are reported back, and the affected days are re-derived.
   */
  async importPunches(v: z.infer<typeof S.PunchImportIn>) {
    return this.db.tx(async () => {
      const nos = [...new Set(v.punches.map((p) => p.employeeNo))];
      const emps = await this.db.query<EmployeeRow>(`SELECT * FROM hr.employee WHERE employee_no = ANY($1)`, [
        nos,
      ]);
      const byNo = new Map(emps.map((e) => [e.employee_no, e]));
      for (const e of emps) await this.assertCanManage('hr.attendance.manage', e);
      if (v.locationId) for (const e of emps) await this.assertLocationOf(e, v.locationId);
      const unknown = nos.filter((n) => !byNo.has(n));
      const touched = new Map<string, { e: EmployeeRow; days: Set<string> }>();
      const locked: { employeeNo: string; punchedAt: string }[] = [];
      let imported = 0;
      let duplicates = 0;
      for (const p of v.punches) {
        const e = byNo.get(p.employeeNo);
        if (!e) continue;
        const day = await this.workDate(p.punchedAt, await this.tz(e));
        try {
          await this.assertOpen(e, day);
        } catch {
          locked.push({ employeeNo: p.employeeNo, punchedAt: p.punchedAt });
          continue;
        }
        const r = await this.db.query(
          `INSERT INTO hr.attendance_punch (id, employee_id, punched_at, direction, method, source, location_id, device_ref, created_by, updated_by)
           SELECT $1, $2, $3, $4, 'biometric', 'device_import', $5, $6, $7, $7
           WHERE NOT EXISTS (SELECT 1 FROM hr.attendance_punch WHERE employee_id = $2 AND punched_at = $3 AND direction = $4 AND NOT is_superseded)
           RETURNING id`,
          [
            uuidv7(),
            e.id,
            p.punchedAt,
            p.direction,
            v.locationId ?? null,
            v.deviceRef,
            RequestContext.userId(),
          ],
        );
        if (!r.length) {
          duplicates++;
          continue;
        }
        imported++;
        const t = touched.get(e.id) ?? { e, days: new Set<string>() };
        t.days.add(day);
        touched.set(e.id, t);
      }
      for (const { e, days } of touched.values()) for (const d of days) await this.deriveRange(e, d, d);
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.attendance_import',
        after: {
          deviceRef: v.deviceRef,
          rows: v.punches.length,
          imported,
          duplicates,
          unknown,
          locked: locked.length,
        },
      });
      return { imported, duplicates, unknownEmployeeNos: unknown, lockedRows: locked };
    });
  }

  /**
   * HR punch correction (DQ 10.8, AC-46). The original punch stays, marked superseded; the corrected time becomes a new
   * manual punch; the correction row keeps both times, the reason and who corrected it. Without `punchId` it records a
   * missing punch (original time NULL).
   */
  async correct(v: z.infer<typeof S.PunchCorrectionIn>) {
    return this.db.tx(async () => {
      const e = await this.employees.byId(v.employeeId);
      await this.assertCanManage('hr.attendance.correct', e);
      const tz = await this.tz(e);
      let original: PunchRow | undefined;
      if (v.punchId) {
        original = await this.db.one<PunchRow>(`SELECT * FROM hr.attendance_punch WHERE id = $1 FOR UPDATE`, [
          v.punchId,
        ]);
        if (!original || original.employee_id !== e.id) throw AppError.notFound('Punch', v.punchId);
        if (original.is_superseded)
          throw AppError.rule(
            'HR_PUNCH_SUPERSEDED',
            'This punch was already corrected; correct the newer punch',
          );
      }
      const direction = v.direction ?? original!.direction;
      const correctedDay = await this.workDate(v.correctedTime, tz);
      const originalDay = original ? await this.workDate(original.punched_at, tz) : null;
      await this.assertOpen(e, correctedDay);
      if (originalDay && originalDay !== correctedDay) await this.assertOpen(e, originalDay);
      if (original)
        await this.db.query(
          `UPDATE hr.attendance_punch SET is_superseded = true, updated_at = now(), updated_by = $2, row_version = row_version + 1 WHERE id = $1`,
          [original.id, RequestContext.userId()],
        );
      const corrected = await this.insertPunch(e, {
        punchedAt: v.correctedTime,
        direction,
        method: 'manual',
        source: 'correction',
        locationId: original?.location_id ?? e.location_id,
        note: v.reason,
      });
      const row = await insertRow<{ id: string }>(this.db, 'hr.punch_correction', {
        employeeId: e.id,
        punchId: original?.id ?? null,
        correctedPunchId: corrected.id,
        workDate: correctedDay,
        direction,
        originalTime: original?.punched_at ?? null,
        correctedTime: v.correctedTime,
        reason: v.reason,
        correctedBy: this.access.requireUserId(),
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.punch_correction',
        subjectId: row.id,
        before: original
          ? { punchId: original.id, punchedAt: original.punched_at, direction: original.direction }
          : null,
        after: row,
      });
      if (originalDay && originalDay !== correctedDay) await this.deriveRange(e, originalDay, originalDay);
      const days = await this.deriveRange(e, correctedDay, correctedDay);
      return { ...toApi(row), day: days[0] ?? null };
    });
  }

  // ---------- derivation ----------

  /**
   * Re-derive attendance days for an employee over a date range (inclusive) and return them. Days before the start
   * date, after the end date, and from today on (unless punched) are skipped. [ASM OD-43] Per-visit inspectors are paid
   * per visit, so days without punches are not recorded as absent for them.
   */
  async deriveRange(e: EmployeeRow, from: string, to: string) {
    const tz = await this.tz(e);
    const today = await this.today(tz);
    const punches = await this.db.query<{ punched_at: Date; direction: Direction; d: string }>(
      `SELECT punched_at, direction, (punched_at AT TIME ZONE $2)::date AS d FROM hr.attendance_punch
       WHERE employee_id = $1 AND NOT is_superseded
         AND punched_at >= ($3::date)::timestamp AT TIME ZONE $2 AND punched_at < ($4::date + 1)::timestamp AT TIME ZONE $2
       ORDER BY punched_at`,
      [e.id, tz, from, to],
    );
    const roster = await this.db.query<ShiftRow & { effective_from: string; weekly_off_days: number[] }>(
      `SELECT a.effective_from, a.weekly_off_days, s.* FROM hr.shift_assignment a JOIN hr.shift s ON s.id = a.shift_id
       WHERE a.employee_id = $1 AND a.effective_from <= $2 ORDER BY a.effective_from DESC`,
      [e.id, to],
    );
    const holidays = new Set(
      (
        await this.db.query<{ holiday_date: string }>(
          `SELECT holiday_date FROM hr.holiday WHERE legal_entity_id = $1 AND (location_id IS NULL OR location_id = $2)
           AND holiday_date BETWEEN $3 AND $4`,
          [e.legal_entity_id, e.location_id, from, to],
        )
      ).map((h) => h.holiday_date),
    );
    const byDay = new Map<string, { at: Date; direction: Direction }[]>();
    for (const p of punches) {
      const l = byDay.get(p.d) ?? [];
      l.push({ at: p.punched_at, direction: p.direction });
      byDay.set(p.d, l);
    }
    const out: Record<string, unknown>[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const ps = byDay.get(d) ?? [];
      if (!ps.length) {
        if (d >= today || d < e.start_date || (e.end_date && d > e.end_date)) continue;
        if (e.employment_type === 'per_visit_inspector') continue;
      }
      const a = roster.find((r) => r.effective_from <= d);
      // [ASM OD-43] without a roster, Sunday is the weekly off.
      const offDays = a ? a.weekly_off_days.map(Number) : [0];
      const r = deriveDay({
        workDate: d,
        punches: ps,
        isHoliday: holidays.has(d),
        isWeeklyOff: offDays.includes(dayOfWeek(d)),
        plannedMinutes: a ? shiftMinutes(a) : null,
      });
      const row = await this.db.one(
        `INSERT INTO hr.attendance_day (id, employee_id, work_date, first_in, last_out, worked_minutes, overtime_minutes, status, shift_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (employee_id, work_date) DO UPDATE SET first_in = EXCLUDED.first_in, last_out = EXCLUDED.last_out,
           worked_minutes = EXCLUDED.worked_minutes, overtime_minutes = EXCLUDED.overtime_minutes, status = EXCLUDED.status,
           shift_id = EXCLUDED.shift_id, derived_at = now(), updated_at = now(), row_version = hr.attendance_day.row_version + 1
         RETURNING *`,
        [
          uuidv7(),
          e.id,
          d,
          r.firstIn,
          r.lastOut,
          r.workedMinutes,
          r.overtimeMinutes,
          r.status,
          a?.id ?? null,
        ],
      );
      out.push(toApi(row!));
    }
    return out;
  }

  /** HR: re-derive a range (for example after a roster or holiday change). */
  async derive(v: z.infer<typeof S.DeriveIn>) {
    this.assertRange(v.from, v.to);
    return this.db.tx(async () => {
      await this.access.assert('hr.attendance.manage', { legalEntityId: v.legalEntityId });
      const emps = await this.db.query<EmployeeRow>(
        `SELECT * FROM hr.employee WHERE legal_entity_id = $1 AND ($2::uuid IS NULL OR id = $2) AND status <> 'exited'`,
        [v.legalEntityId, v.employeeId ?? null],
      );
      let days = 0;
      for (const e of emps) {
        // month by month, skipping months whose payroll inputs are locked
        for (let m = v.from.slice(0, 7); `${m}-01` <= v.to; m = addDays(`${m}-01`, 32).slice(0, 7)) {
          const b = monthBounds(m);
          const from = v.from > b.from ? v.from : b.from;
          const to = v.to < b.to ? v.to : b.to;
          try {
            await this.assertOpen(e, from);
          } catch {
            continue;
          }
          days += (await this.deriveRange(e, from, to)).length;
        }
      }
      return { employees: emps.length, days };
    });
  }

  /** Job: derive yesterday for every active employee (fills absent days). */
  async deriveYesterday(): Promise<number> {
    const emps = await this.db.query<EmployeeRow & { yesterday: string }>(
      `SELECT e.*, ((now() AT TIME ZONE le.timezone)::date - 1) AS yesterday
       FROM hr.employee e JOIN org.legal_entity le ON le.id = e.legal_entity_id WHERE e.status = 'active'`,
    );
    let n = 0;
    for (const e of emps) {
      try {
        await this.db.tx(async () => {
          await this.assertOpen(e, e.yesterday);
          n += (await this.deriveRange(e, e.yesterday, e.yesterday)).length;
        });
      } catch {
        // a locked month: nothing to derive
      }
    }
    return n;
  }

  private assertRange(from: string, to: string) {
    if (to < from) throw AppError.badRequest('HR_BAD_RANGE', '`to` is before `from`');
    if (addDays(from, MAX_RANGE_DAYS) < to)
      throw AppError.badRequest('HR_BAD_RANGE', `The range is limited to ${MAX_RANGE_DAYS} days`);
  }

  // ---------- reads ----------

  /** Back Office attendance register (hr.attendance.view, scoped by the employee's entity and location). */
  async days(q: z.infer<typeof S.AttendanceQuery>) {
    this.assertRange(q.from, q.to);
    const f = await this.access.scopeFilter('hr.attendance.view');
    const p: unknown[] = [q.from, q.to];
    const where = [`d.work_date BETWEEN $1 AND $2`, scopeSql(f, 'e.legal_entity_id', 'e.location_id', p)];
    if (q.employeeId) where.push(`d.employee_id = $${p.push(q.employeeId)}`);
    if (q.legalEntityId) where.push(`e.legal_entity_id = $${p.push(q.legalEntityId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT d.*, e.employee_no, e.full_name AS employee_name FROM hr.attendance_day d JOIN hr.employee e ON e.id = d.employee_id
         WHERE ${where.join(' AND ')} ORDER BY e.employee_no, d.work_date LIMIT $${p.length}`,
        p,
      ),
    );
  }

  /** Punches for one employee, superseded ones included, with their corrections. */
  async punches(q: z.infer<typeof S.AttendanceQuery>) {
    this.assertRange(q.from, q.to);
    if (!q.employeeId) throw AppError.badRequest('HR_EMPLOYEE_REQUIRED', 'employeeId is required');
    const e = await this.employees.byId(q.employeeId);
    await this.assertCanManage('hr.attendance.view', e);
    return this.punchRows(e, q.from, q.to);
  }

  private async punchRows(e: EmployeeRow, from: string, to: string) {
    const tz = await this.tz(e);
    return toApiAll(
      await this.db.query(
        `SELECT p.*, (p.punched_at AT TIME ZONE $2)::date AS work_date, c.id AS correction_id, c.corrected_time, c.reason AS correction_reason
         FROM hr.attendance_punch p LEFT JOIN hr.punch_correction c ON c.punch_id = p.id
         WHERE p.employee_id = $1 AND p.punched_at >= ($3::date)::timestamp AT TIME ZONE $2
           AND p.punched_at < ($4::date + 1)::timestamp AT TIME ZONE $2
         ORDER BY p.punched_at, p.created_at`,
        [e.id, tz, from, to],
      ),
    );
  }

  async corrections(q: z.infer<typeof S.AttendanceQuery>) {
    this.assertRange(q.from, q.to);
    const f = await this.access.scopeFilter('hr.attendance.view');
    const p: unknown[] = [q.from, q.to];
    const where = [`c.work_date BETWEEN $1 AND $2`, scopeSql(f, 'e.legal_entity_id', 'e.location_id', p)];
    if (q.employeeId) where.push(`c.employee_id = $${p.push(q.employeeId)}`);
    if (q.legalEntityId) where.push(`e.legal_entity_id = $${p.push(q.legalEntityId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT c.*, e.employee_no, e.full_name AS employee_name, u.display_name AS corrected_by_name
         FROM hr.punch_correction c JOIN hr.employee e ON e.id = c.employee_id JOIN iam."user" u ON u.id = c.corrected_by
         WHERE ${where.join(' AND ')} ORDER BY c.work_date, c.created_at LIMIT $${p.length}`,
        p,
      ),
    );
  }

  /** Field: own attendance days and punches. */
  async mine(q: z.infer<typeof S.SelfAttendanceQuery>) {
    this.assertRange(q.from, q.to);
    const e = await this.employees.me();
    const days = await this.db.query(
      `SELECT * FROM hr.attendance_day WHERE employee_id = $1 AND work_date BETWEEN $2 AND $3 ORDER BY work_date`,
      [e.id, q.from, q.to],
    );
    return { days: toApiAll(days), punches: await this.punchRows(e, q.from, q.to) };
  }

  /** Field: the line manager's team attendance (direct reports, spec §11.2 LINE_MANAGER "team attendance"). */
  async team(q: z.infer<typeof S.SelfAttendanceQuery>) {
    this.assertRange(q.from, q.to);
    const me = await this.employees.me();
    return toApiAll(
      await this.db.query(
        `SELECT d.*, e.employee_no, e.full_name AS employee_name FROM hr.attendance_day d JOIN hr.employee e ON e.id = d.employee_id
         WHERE e.manager_employee_id = $1 AND d.work_date BETWEEN $2 AND $3 ORDER BY e.employee_no, d.work_date`,
        [me.id, q.from, q.to],
      ),
    );
  }

  // ---------- monthly summary ----------

  /**
   * Monthly attendance per employee of an entity (no permission check: callers check). Re-derives the open part of the
   * month first, so absent days are filled in.
   */
  async monthly(legalEntityId: string, month: string, opts: { derive: boolean; employeeIds?: string[] }) {
    const { from, to, days } = monthBounds(month);
    const emps = await this.db.query<EmployeeRow>(
      `SELECT * FROM hr.employee WHERE legal_entity_id = $1 AND start_date <= $3 AND (end_date IS NULL OR end_date >= $2)
         AND ($4::uuid[] IS NULL OR id = ANY($4))
       ORDER BY employee_no`,
      [legalEntityId, from, to, opts.employeeIds ?? null],
    );
    if (opts.derive) for (const e of emps) await this.deriveRange(e, from, to);
    const agg = await this.db.query<{
      employee_id: string;
      present: string;
      absent: string;
      weekly_off: string;
      holiday: string;
      incomplete: string;
      worked: string;
      overtime: string;
    }>(
      `SELECT employee_id,
         count(*) FILTER (WHERE status = 'present') AS present, count(*) FILTER (WHERE status = 'absent') AS absent,
         count(*) FILTER (WHERE status = 'weekly_off') AS weekly_off, count(*) FILTER (WHERE status = 'holiday') AS holiday,
         count(*) FILTER (WHERE status = 'incomplete') AS incomplete,
         coalesce(sum(worked_minutes), 0) AS worked, coalesce(sum(overtime_minutes), 0) AS overtime
       FROM hr.attendance_day WHERE employee_id = ANY($1) AND work_date BETWEEN $2 AND $3 GROUP BY employee_id`,
      [emps.map((e) => e.id), from, to],
    );
    const byId = new Map(agg.map((a) => [a.employee_id, a]));
    return {
      legalEntityId,
      month,
      daysInMonth: days,
      employees: emps.map((e) => {
        const a = byId.get(e.id);
        return {
          employeeId: e.id,
          employeeNo: e.employee_no,
          fullName: e.full_name,
          employmentType: e.employment_type,
          locationId: e.location_id,
          present: Number(a?.present ?? 0),
          absent: Number(a?.absent ?? 0),
          weeklyOff: Number(a?.weekly_off ?? 0),
          holiday: Number(a?.holiday ?? 0),
          incomplete: Number(a?.incomplete ?? 0),
          workedMinutes: Number(a?.worked ?? 0),
          overtimeMinutes: Number(a?.overtime ?? 0),
        };
      }),
    };
  }

  /** Back Office monthly attendance summary (attendance register, §4.17(e)). */
  async summary(q: z.infer<typeof S.SummaryQuery>) {
    const f = await this.access.scopeFilter('hr.attendance.view');
    const p: unknown[] = [q.legalEntityId];
    const ids = (
      await this.db.query<{ id: string }>(
        `SELECT e.id FROM hr.employee e WHERE e.legal_entity_id = $1 AND ${scopeSql(f, 'e.legal_entity_id', 'e.location_id', p)}`,
        p,
      )
    ).map((r) => r.id);
    const locked = await this.db.one(
      `SELECT 1 FROM hr.payroll_period WHERE legal_entity_id = $1 AND period_month = $2 AND status <> 'open'`,
      [q.legalEntityId, `${q.month}-01`],
    );
    return this.db.tx(() => this.monthly(q.legalEntityId, q.month, { derive: !locked, employeeIds: ids }));
  }
}
