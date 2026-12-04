import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../db/sql.js';
import { AppError } from '../errors/app-error.js';
import { ApprovalService } from '../wf/approval.service.js';
import { AuthService } from './auth.service.js';
import { randomToken, sha256 } from './crypto.js';

export const UserIn = z.object({
  email: z.email(),
  displayName: z.string().trim().min(1).max(120),
  userType: z.enum(['staff', 'external_reviewer', 'agency_inspector', 'service']).default('staff'),
  employeeId: z.uuid().optional(),
  password: z.string().min(12).max(200),
});
export const AssignIn = z.object({
  roleCode: z.string().min(2).max(40),
  scopeType: z.enum(['global', 'legal_entity', 'location']),
  scopeId: z.uuid().optional(),
  validFrom: z.iso.date().optional(),
  validTo: z.iso.date().optional(),
});
export const RoleIn = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/),
  name: z.string().min(1).max(120),
  defaultScope: z.enum(['global', 'legal_entity', 'location']).default('global'),
});
export const DeviceIn = z.object({
  locationId: z.uuid(),
  deviceType: z.enum(['till_pc', 'tablet', 'handheld', 'field_phone']),
  label: z.string().max(60).optional(),
});

/** Users, roles, assignments and devices (spec §5.4.3, §11). */
@Injectable()
export class UsersService implements OnModuleInit {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
  ) {}

  onModuleInit() {
    // Sensitive permissions are added to custom roles only after Founder approval (spec §11.1).
    this.approvals.registerHandler('iam.role_permission', {
      onApproved: async (o) => {
        await this.db.query(
          `INSERT INTO iam.role_permission (role_id, permission_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
          [o.snapshot.roleId, o.snapshot.permissionId],
        );
        await this.audit.record({
          action: 'update',
          subjectType: 'iam.role',
          subjectId: o.snapshot.roleId as string,
          after: { granted: o.snapshot.permission },
        });
      },
      onRejected: async () => undefined,
    });
    // H2: roles carrying sensitive permissions are assigned only after Founder approval (§11.3).
    this.approvals.registerHandler('iam.role_assignment', {
      onApproved: async (o) => {
        const s = o.snapshot as z.infer<typeof AssignIn> & { userId: string; roleId: string };
        await this.insertAssignment(o.subjectId, s.userId, s.roleId, s);
      },
      onRejected: async () => undefined,
    });
  }

  private async revokeSessions(userId: string) {
    await this.db.query(
      `UPDATE iam.refresh_token SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
  }

  listUsers() {
    return this.db
      .query(
        `SELECT u.id, u.email, u.display_name, u.user_type, u.status, u.mfa_required, u.mfa_enrolled, u.last_login_at, u.row_version,
           coalesce(json_agg(json_build_object('assignmentId', ra.id, 'role', r.code, 'scopeType', ra.scope_type, 'scopeId', ra.scope_id))
             FILTER (WHERE ra.id IS NOT NULL), '[]') AS roles
         FROM iam."user" u LEFT JOIN iam.role_assignment ra ON ra.user_id = u.id LEFT JOIN iam.role r ON r.id = ra.role_id
         GROUP BY u.id ORDER BY u.email`,
      )
      .then(toApiAll);
  }

  async createUser(v: z.infer<typeof UserIn>) {
    const passwordHash = await this.auth.hashPassword(v.password);
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'iam."user"', {
        email: v.email,
        displayName: v.displayName,
        userType: v.userType,
        employeeId: v.employeeId,
        passwordHash,
        status: 'active',
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'iam.user',
        subjectId: row.id as string,
        after: { email: v.email, userType: v.userType },
      });
      return this.publicUser(row);
    });
  }

  private publicUser(row: Record<string, unknown>) {
    const { password_hash: _p, mfa_secret: _m, pin_hash: _pin, ...rest } = row;
    return toApi(rest);
  }

  async setStatus(id: string, status: 'active' | 'locked' | 'deactivated') {
    return this.db.tx(async () => {
      const row = await updateRow(this.db, 'iam."user"', id, { status, failedLogins: 0 });
      if (status !== 'active')
        await this.db.query(
          `UPDATE iam.refresh_token SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
          [id],
        );
      await this.audit.record({
        action: 'state_change',
        subjectType: 'iam.user',
        subjectId: id,
        after: { status },
      });
      return this.publicUser(row);
    });
  }

  async resetPassword(id: string, password: string) {
    const passwordHash = await this.auth.hashPassword(password);
    return this.db.tx(async () => {
      await updateRow(this.db, 'iam."user"', id, { passwordHash });
      await this.db.query(
        `UPDATE iam.refresh_token SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
        [id],
      );
      await this.audit.record({
        action: 'update',
        subjectType: 'iam.user',
        subjectId: id,
        after: { password: 'reset' },
      });
      return { id };
    });
  }

  /** IT admin sets or resets a staff PIN; this also clears a PIN lockout (spec §13.2). */
  async setPin(id: string, pin: string) {
    await this.db.tx(async () => {
      await this.auth.storePin(id, pin);
      await this.audit.record({
        action: 'update',
        subjectType: 'iam.user',
        subjectId: id,
        after: { pin: 'reset_by_admin' },
      });
    });
    return { id };
  }

  async assignRole(userId: string, v: z.infer<typeof AssignIn>) {
    if ((v.scopeType === 'global') !== (v.scopeId === undefined)) {
      throw AppError.badRequest(
        'SCOPE_INVALID',
        'scopeId is required for legal_entity and location scopes, and not allowed for global',
      );
    }
    if (userId === RequestContext.userId())
      throw AppError.forbidden('IAM_SELF_ASSIGN', 'You cannot change your own role assignments');
    return this.db.tx(async () => {
      const role = await this.db.one<{ id: string }>(`SELECT id FROM iam.role WHERE code = $1`, [v.roleCode]);
      if (!role) throw AppError.notFound('Role', v.roleCode);
      if (
        v.scopeType === 'legal_entity' &&
        !(await this.db.one(`SELECT 1 FROM org.legal_entity WHERE id = $1`, [v.scopeId]))
      ) {
        throw AppError.notFound('Legal entity', v.scopeId);
      }
      if (
        v.scopeType === 'location' &&
        !(await this.db.one(`SELECT 1 FROM org.location WHERE id = $1`, [v.scopeId]))
      ) {
        throw AppError.notFound('Location', v.scopeId);
      }
      if (await this.roleIsSensitive(role.id)) {
        const assignmentId = uuidv7();
        const req = await this.approvals.request({
          policyCode: 'SENSITIVE_ROLE_ASSIGN',
          subjectType: 'iam.role_assignment',
          subjectId: assignmentId,
          snapshot: { userId, roleId: role.id, ...v },
          excludedDeciders: [userId], // the grantee may never approve their own role
        });
        return { status: 'pending_approval', approvalRequestId: req.id, assignmentId };
      }
      return this.insertAssignment(uuidv7(), userId, role.id, v);
    });
  }

  private async roleIsSensitive(roleId: string): Promise<boolean> {
    return !!(await this.db.one(
      `SELECT 1 FROM iam.role_permission rp JOIN iam.permission p ON p.id = rp.permission_id
       WHERE rp.role_id = $1 AND p.is_sensitive LIMIT 1`,
      [roleId],
    ));
  }

  private async insertAssignment(id: string, userId: string, roleId: string, v: z.infer<typeof AssignIn>) {
    const row = await insertRow(this.db, 'iam.role_assignment', {
      id,
      userId,
      roleId,
      scopeType: v.scopeType,
      scopeId: v.scopeId ?? null,
      validFrom: v.validFrom,
      validTo: v.validTo,
    });
    // MFA becomes mandatory once a user holds any sensitive permission (spec §11.1).
    await this.db.query(
      `UPDATE iam."user" SET mfa_required = true WHERE id = $1 AND EXISTS (
         SELECT 1 FROM iam.role_permission rp JOIN iam.permission p ON p.id = rp.permission_id
         WHERE rp.role_id = $2 AND p.is_sensitive)`,
      [userId, roleId],
    );
    await this.revokeSessions(userId); // L1: new rights take effect on a fresh login
    await this.audit.record({
      action: 'create',
      subjectType: 'iam.role_assignment',
      subjectId: row.id as string,
      after: { userId, ...v },
    });
    return toApi(row);
  }

  async removeAssignment(userId: string, assignmentId: string) {
    if (userId === RequestContext.userId())
      throw AppError.forbidden('IAM_SELF_ASSIGN', 'You cannot change your own role assignments');
    return this.db.tx(async () => {
      const r = await this.db.one(
        `DELETE FROM iam.role_assignment WHERE id = $1 AND user_id = $2 RETURNING *`,
        [assignmentId, userId],
      );
      if (!r) throw AppError.notFound('Role assignment', assignmentId);
      await this.revokeSessions(userId);
      await this.audit.record({
        action: 'delete',
        subjectType: 'iam.role_assignment',
        subjectId: assignmentId,
        before: r,
      });
      return { id: assignmentId };
    });
  }

  listRoles() {
    return this.db
      .query(
        `SELECT r.*, coalesce(array_agg(p.code ORDER BY p.code) FILTER (WHERE p.code IS NOT NULL), '{}') AS permissions
         FROM iam.role r LEFT JOIN iam.role_permission rp ON rp.role_id = r.id LEFT JOIN iam.permission p ON p.id = rp.permission_id
         GROUP BY r.id ORDER BY r.code`,
      )
      .then(toApiAll);
  }

  listPermissions() {
    return this.db.query(`SELECT * FROM iam.permission ORDER BY code`).then(toApiAll);
  }

  async createRole(v: z.infer<typeof RoleIn>) {
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'iam.role', { ...v, isSystem: false });
      await this.audit.record({
        action: 'create',
        subjectType: 'iam.role',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  /** Add a permission to a custom role. Sensitive permissions go through SENSITIVE_ROLE_GRANT approval. */
  async addRolePermission(roleId: string, permissionCode: string) {
    return this.db.tx(async () => {
      const role = await this.db.one<{ is_system: boolean; code: string }>(
        `SELECT is_system, code FROM iam.role WHERE id = $1`,
        [roleId],
      );
      if (!role) throw AppError.notFound('Role', roleId);
      if (role.is_system)
        throw AppError.rule('ROLE_IS_SYSTEM', 'System roles are changed by migrations only');
      const perm = await this.db.one<{ id: string; is_sensitive: boolean }>(
        `SELECT id, is_sensitive FROM iam.permission WHERE code = $1`,
        [permissionCode],
      );
      if (!perm) throw AppError.notFound('Permission', permissionCode);
      if (perm.is_sensitive) {
        const req = await this.approvals.request({
          policyCode: 'SENSITIVE_ROLE_GRANT',
          subjectType: 'iam.role_permission',
          subjectId: roleId,
          snapshot: { roleId, permissionId: perm.id, permission: permissionCode, role: role.code },
        });
        return { status: 'pending_approval', approvalRequestId: req.id };
      }
      await this.db.query(
        `INSERT INTO iam.role_permission (role_id, permission_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [roleId, perm.id],
      );
      await this.audit.record({
        action: 'update',
        subjectType: 'iam.role',
        subjectId: roleId,
        after: { granted: permissionCode },
      });
      return { status: 'granted' };
    });
  }

  // ---------- devices ----------
  listDevices(locationId?: string) {
    return this.db
      .query(
        `SELECT id, location_id, device_type, label, status, created_at FROM iam.device WHERE ($1::uuid IS NULL OR location_id = $1) ORDER BY created_at`,
        [locationId ?? null],
      )
      .then(toApiAll);
  }

  /** Enrol a device. The device token is returned once and stored only as a hash (spec §7.7). */
  async enrolDevice(v: z.infer<typeof DeviceIn>) {
    const token = `dev_${randomToken(24)}`;
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'iam.device', {
        ...v,
        deviceTokenHash: sha256(token),
        status: 'active',
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'iam.device',
        subjectId: row.id as string,
        after: { ...v },
      });
      return {
        ...toApi({
          id: row.id,
          location_id: row.location_id,
          device_type: row.device_type,
          label: row.label,
          status: row.status,
        }),
        deviceToken: token,
      };
    });
  }

  async revokeDevice(id: string) {
    return this.db.tx(async () => {
      const row = await updateRow(this.db, 'iam.device', id, { status: 'revoked' });
      // PIN sessions bound to the device end with it (spec §13.2).
      await this.db.query(
        `UPDATE iam.refresh_token SET revoked_at = now() WHERE device_id = $1 AND revoked_at IS NULL`,
        [id],
      );
      await this.audit.record({
        action: 'state_change',
        subjectType: 'iam.device',
        subjectId: id,
        after: { status: 'revoked' },
      });
      return toApi({ id: row.id, status: row.status });
    });
  }
}
