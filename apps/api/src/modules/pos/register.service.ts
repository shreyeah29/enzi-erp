import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { sha256 } from '../../platform/iam/crypto.js';
import { OrgService } from '../../platform/org/org.service.js';
import type * as S from './pos.schemas.js';

export interface RegisterRow {
  id: string;
  location_id: string;
  code: string;
  name: string | null;
  device_id: string;
  card_terminal_ref: string | null;
  status: 'active' | 'inactive';
  row_version: number;
}

export const DEVICE_HEADER = 'x-device-token';

/**
 * Registers (spec §5.14, §10.2): one per till, bound to the till PC enrolled as an `iam.device` (enrolment is
 * IT's job through the platform devices endpoint). Session opening and sale completion prove the request comes from
 * that device with its token (header `X-Device-Token`); a revoked device can no longer sell.
 */
@Injectable()
export class RegisterService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
  ) {}

  private async device(id: string) {
    const d = await this.db.one<{ id: string; location_id: string; device_type: string; status: string }>(
      `SELECT id, location_id, device_type, status FROM iam.device WHERE id = $1`,
      [id],
    );
    if (!d) throw AppError.notFound('Device', id);
    return d;
  }

  async create(v: z.infer<typeof S.RegisterIn>) {
    const loc = await this.org.location(v.locationId);
    if (loc.type !== 'store') throw AppError.rule('POS_NOT_A_STORE', 'Registers belong to store locations');
    await this.access.assert('pos.register.manage', { legalEntityId: loc.legalEntityId, locationId: loc.id });
    const d = await this.device(v.deviceId);
    if (d.location_id !== loc.id || d.status !== 'active' || d.device_type !== 'till_pc')
      throw AppError.rule(
        'POS_DEVICE_INVALID',
        'A register is bound to an active till PC enrolled at the same store',
      );
    return this.db.tx(async () => {
      const dup = await this.db.one(`SELECT 1 FROM pos.register WHERE location_id = $1 AND code = $2`, [
        loc.id,
        v.code,
      ]);
      if (dup)
        throw AppError.conflict('POS_REGISTER_EXISTS', `Register ${v.code} already exists at this store`);
      const row = await insertRow<RegisterRow>(this.db, 'pos.register', { ...v, status: 'active' });
      await this.audit.record({
        action: 'create',
        subjectType: 'pos.register',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  async update(id: string, v: z.infer<typeof S.RegisterPatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await getRow<RegisterRow>(this.db, 'pos.register', id, 'Register');
      await this.access.assert('pos.register.manage', { locationId: before.location_id });
      if (v.deviceId) {
        const d = await this.device(v.deviceId);
        if (d.location_id !== before.location_id || d.status !== 'active' || d.device_type !== 'till_pc')
          throw AppError.rule(
            'POS_DEVICE_INVALID',
            'A register is bound to an active till PC at the same store',
          );
      }
      const row = await updateRow<RegisterRow>(this.db, 'pos.register', id, v, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'pos.register',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  async list(q: z.infer<typeof S.RegisterQuery>) {
    const f = await this.access.scopeFilter('pos.register.view');
    const p: unknown[] = [];
    const where = [
      `r.location_id IN (SELECT id FROM org.location l WHERE ${scopeSql(f, 'l.legal_entity_id', 'l.id', p)})`,
    ];
    if (q.locationId) where.push(`r.location_id = $${p.push(q.locationId)}`);
    const rows = await this.db.query(
      `SELECT r.*, (SELECT s.id FROM pos.session s WHERE s.register_id = r.id AND s.status IN ('open','closing')) AS current_session_id
       FROM pos.register r WHERE ${where.join(' AND ')} ORDER BY r.location_id, r.code`,
      p,
    );
    return toApiAll(rows);
  }

  async row(id: string): Promise<RegisterRow> {
    return getRow<RegisterRow>(this.db, 'pos.register', id, 'Register');
  }

  /** The request must come from the register's own, active till device (§6.7 validation "device is registered"). */
  async assertDevice(reg: RegisterRow, token: string | string[] | undefined): Promise<void> {
    if (reg.status !== 'active')
      throw AppError.rule('POS_REGISTER_INACTIVE', `Register ${reg.code} is inactive`);
    if (typeof token !== 'string' || !token)
      throw AppError.forbidden('POS_DEVICE_REQUIRED', 'This action must come from the register device');
    const d = await this.db.one<{ status: string; device_token_hash: string | null }>(
      `SELECT status, device_token_hash FROM iam.device WHERE id = $1`,
      [reg.device_id],
    );
    if (!d || d.device_token_hash !== sha256(token))
      throw AppError.forbidden('POS_DEVICE_MISMATCH', 'The device is not the one bound to this register');
    if (d.status !== 'active')
      throw AppError.forbidden('POS_DEVICE_REVOKED', 'The register device is not active');
  }
}
