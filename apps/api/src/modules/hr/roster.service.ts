import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { EmployeeService } from './employee.service.js';
import type * as S from './hr.schemas.js';

export interface ShiftRow {
  id: string;
  code: string;
  name: string;
  start_time: string;
  end_time: string;
  break_minutes: number;
  active: boolean;
}

/** Planned minutes of a shift: end - start - break (day shifts only, [ASM OD-43]). */
export function shiftMinutes(s: Pick<ShiftRow, 'start_time' | 'end_time' | 'break_minutes'>): number {
  const m = (t: string) => {
    const [h, mi] = t.split(':');
    return Number(h) * 60 + Number(mi);
  };
  return Math.max(0, m(s.end_time) - m(s.start_time) - s.break_minutes);
}

/**
 * Attendance policy tables (spec §4.17 "Shifts, weekly offs, overtime", OD-43 default "policy tables"): shifts, the
 * per-employee roster (shift + weekly-off days from a date) and holidays per legal entity or location. HR maintains them
 * until the HR policy (DQ 10.5) is shared; the rules can then change without code.
 */
@Injectable()
export class RosterService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(EmployeeService) private readonly employees: EmployeeService,
  ) {}

  // ---------- shifts ----------

  shifts() {
    return this.db.query(`SELECT * FROM hr.shift ORDER BY code`).then(toApiAll);
  }

  async createShift(v: z.infer<typeof S.ShiftIn>) {
    return this.db.tx(async () => {
      if (v.endTime <= v.startTime)
        throw AppError.rule('HR_SHIFT_TIMES', 'A shift must end after it starts (day shifts only)');
      const dup = await this.db.one(`SELECT 1 FROM hr.shift WHERE code = $1`, [v.code]);
      if (dup) throw AppError.conflict('HR_SHIFT_CODE_TAKEN', `Shift ${v.code} exists`);
      const row = await insertRow<ShiftRow>(this.db, 'hr.shift', v);
      if (shiftMinutes(row) <= 0) throw AppError.rule('HR_SHIFT_TIMES', 'The break is longer than the shift');
      await this.audit.record({ action: 'create', subjectType: 'hr.shift', subjectId: row.id, after: row });
      return toApi(row);
    });
  }

  async updateShift(id: string, v: Partial<z.infer<typeof S.ShiftIn>>, version?: number) {
    return this.db.tx(async () => {
      const before = await this.db.one<ShiftRow>(`SELECT * FROM hr.shift WHERE id = $1 FOR UPDATE`, [id]);
      if (!before) throw AppError.notFound('Shift', id);
      const { code: _code, ...patch } = v;
      const row = await updateRow<ShiftRow>(this.db, 'hr.shift', id, patch, version);
      if (row.end_time <= row.start_time || shiftMinutes(row) <= 0)
        throw AppError.rule(
          'HR_SHIFT_TIMES',
          'A shift must end after it starts and be longer than its break',
        );
      await this.audit.record({
        action: 'update',
        subjectType: 'hr.shift',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  // ---------- roster ----------

  async assignments(employeeId: string) {
    const e = await this.employees.byId(employeeId);
    await this.access.assert('hr.attendance.view', {
      legalEntityId: e.legal_entity_id,
      locationId: e.location_id,
    });
    return toApiAll(
      await this.db.query(
        `SELECT a.*, s.code AS shift_code, s.name AS shift_name FROM hr.shift_assignment a JOIN hr.shift s ON s.id = a.shift_id
         WHERE a.employee_id = $1 ORDER BY a.effective_from DESC`,
        [employeeId],
      ),
    );
  }

  async assign(employeeId: string, v: z.infer<typeof S.ShiftAssignmentIn>) {
    return this.db.tx(async () => {
      const e = await this.employees.byId(employeeId);
      await this.access.assert('hr.attendance.manage', {
        legalEntityId: e.legal_entity_id,
        locationId: e.location_id,
      });
      const s = await this.db.one<ShiftRow>(`SELECT * FROM hr.shift WHERE id = $1`, [v.shiftId]);
      if (!s) throw AppError.notFound('Shift', v.shiftId);
      if (!s.active) throw AppError.rule('HR_SHIFT_INACTIVE', `Shift ${s.code} is inactive`);
      // as strings: the row helpers pass string arrays through as Postgres arrays
      const weeklyOffDays = [...new Set(v.weeklyOffDays)].sort().map(String);
      const existing = await this.db.one<{ id: string }>(
        `SELECT id FROM hr.shift_assignment WHERE employee_id = $1 AND effective_from = $2 FOR UPDATE`,
        [employeeId, v.effectiveFrom],
      );
      const row = existing
        ? await updateRow(this.db, 'hr.shift_assignment', existing.id, { shiftId: v.shiftId, weeklyOffDays })
        : await insertRow(this.db, 'hr.shift_assignment', {
            employeeId,
            shiftId: v.shiftId,
            effectiveFrom: v.effectiveFrom,
            weeklyOffDays,
          });
      await this.audit.record({
        action: existing ? 'update' : 'create',
        subjectType: 'hr.shift_assignment',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  // ---------- holidays ----------

  async holidays(q: z.infer<typeof S.HolidayQuery>) {
    const p: unknown[] = [];
    const where = ['true'];
    if (q.legalEntityId) where.push(`h.legal_entity_id = $${p.push(q.legalEntityId)}`);
    if (q.year) where.push(`extract(year FROM h.holiday_date) = $${p.push(q.year)}`);
    return toApiAll(
      await this.db.query(
        `SELECT h.* FROM hr.holiday h WHERE ${where.join(' AND ')} ORDER BY h.holiday_date, h.name`,
        p,
      ),
    );
  }

  async addHoliday(v: z.infer<typeof S.HolidayIn>) {
    return this.db.tx(async () => {
      await this.access.assert('hr.attendance.manage', { legalEntityId: v.legalEntityId });
      await this.org.legalEntity(v.legalEntityId);
      if (v.locationId) {
        const loc = await this.org.location(v.locationId);
        if (loc.legalEntityId !== v.legalEntityId)
          throw AppError.rule('HR_LOCATION_ENTITY_MISMATCH', 'The location belongs to another legal entity');
      }
      const dup = await this.db.one(
        `SELECT 1 FROM hr.holiday WHERE legal_entity_id = $1 AND location_id IS NOT DISTINCT FROM $2 AND holiday_date = $3`,
        [v.legalEntityId, v.locationId ?? null, v.holidayDate],
      );
      if (dup) throw AppError.conflict('HR_HOLIDAY_EXISTS', 'A holiday already exists on that date');
      const row = await insertRow(this.db, 'hr.holiday', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'hr.holiday',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async removeHoliday(id: string) {
    return this.db.tx(async () => {
      const h = await this.db.one<{ id: string; legal_entity_id: string; location_id: string | null }>(
        `SELECT * FROM hr.holiday WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!h) throw AppError.notFound('Holiday', id);
      await this.access.assert('hr.attendance.manage', { legalEntityId: h.legal_entity_id });
      await this.db.query(`DELETE FROM hr.holiday WHERE id = $1`, [id]);
      await this.audit.record({ action: 'delete', subjectType: 'hr.holiday', subjectId: id, before: h });
      return { deleted: true };
    });
  }
}
