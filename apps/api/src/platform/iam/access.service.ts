import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { AppError } from '../errors/app-error.js';

export type Scope =
  | { type: 'global' }
  | { type: 'legal_entity'; id: string }
  | { type: 'location'; id: string; legalEntityId: string };
export interface Target {
  legalEntityId?: string | null;
  locationId?: string | null;
}
export interface ScopeFilter {
  all: boolean;
  legalEntityIds: string[];
  locationIds: string[];
}

interface Grants {
  perms: Map<string, Scope[]>;
  roles: Map<string, Scope[]>;
}

/**
 * Permission + scope checks (spec §11.1, AC-02). A role assignment grants its permissions only inside its scope:
 * global, a legal entity (and every location of that entity), or a single location.
 */
@Injectable()
export class AccessService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async grantsFor(userId: string): Promise<Grants> {
    const ctx = RequestContext.current();
    const key = `grants:${userId}`;
    const cached = ctx.cache.get(key) as Grants | undefined;
    if (cached) return cached;
    const rows = await this.db.query<{
      role_code: string;
      perm_code: string | null;
      scope_type: Scope['type'];
      scope_id: string | null;
      loc_le: string | null;
    }>(
      `SELECT r.code AS role_code, p.code AS perm_code, ra.scope_type, ra.scope_id, l.legal_entity_id AS loc_le
       FROM iam.role_assignment ra
       JOIN iam.role r ON r.id = ra.role_id
       LEFT JOIN iam.role_permission rp ON rp.role_id = r.id
       LEFT JOIN iam.permission p ON p.id = rp.permission_id
       LEFT JOIN org.location l ON ra.scope_type = 'location' AND l.id = ra.scope_id
       WHERE ra.user_id = $1
         AND (ra.valid_from IS NULL OR ra.valid_from <= current_date)
         AND (ra.valid_to IS NULL OR ra.valid_to >= current_date)`,
      [userId],
    );
    const grants: Grants = { perms: new Map(), roles: new Map() };
    for (const r of rows) {
      const scope: Scope =
        r.scope_type === 'global'
          ? { type: 'global' }
          : r.scope_type === 'legal_entity'
            ? { type: 'legal_entity', id: r.scope_id! }
            : { type: 'location', id: r.scope_id!, legalEntityId: r.loc_le! };
      push(grants.roles, r.role_code, scope);
      if (r.perm_code) push(grants.perms, r.perm_code, scope);
    }
    ctx.cache.set(key, grants);
    return grants;
  }

  private currentUserId(): string | null {
    return RequestContext.userId();
  }

  /** The acting user id, or a 401 for anonymous callers. */
  requireUserId(): string {
    const id = RequestContext.userId();
    if (!id) throw AppError.unauthorized();
    return id;
  }

  /** True for the system actor (jobs, event handlers) and for users holding the permission in a covering scope. */
  async can(permission: string, target: Target = {}): Promise<boolean> {
    const actor = RequestContext.actor();
    if (actor.type === 'system') return true;
    const userId = this.currentUserId();
    if (!userId) return false;
    const scopes = (await this.grantsFor(userId)).perms.get(permission) ?? [];
    return scopes.some((s) => covers(s, target));
  }

  async canAnywhere(permission: string): Promise<boolean> {
    if (RequestContext.actor().type === 'system') return true;
    const userId = this.currentUserId();
    if (!userId) return false;
    return ((await this.grantsFor(userId)).perms.get(permission) ?? []).length > 0;
  }

  async assert(permission: string, target: Target = {}): Promise<void> {
    if (await this.can(permission, target)) return;
    await this.audit.recordDetached({
      action: 'denied',
      subjectType: 'permission',
      after: { permission, ...target },
    });
    throw AppError.forbidden(
      'FORBIDDEN',
      `Missing permission ${permission} for this ${target.locationId ? 'location' : target.legalEntityId ? 'legal entity' : 'resource'}`,
      {
        permission,
      },
    );
  }

  /** For list endpoints: which entities/locations may the caller see with this permission? */
  async scopeFilter(permission: string): Promise<ScopeFilter> {
    if (RequestContext.actor().type === 'system') return { all: true, legalEntityIds: [], locationIds: [] };
    const userId = this.currentUserId();
    const scopes = userId ? ((await this.grantsFor(userId)).perms.get(permission) ?? []) : [];
    return {
      all: scopes.some((s) => s.type === 'global'),
      legalEntityIds: scopes.flatMap((s) => (s.type === 'legal_entity' ? [s.id] : [])),
      locationIds: scopes.flatMap((s) => (s.type === 'location' ? [s.id] : [])),
    };
  }

  /** Does the user hold this role in a scope covering the target? Used by approval steps. */
  async hasRole(userId: string, roleCode: string, target: Target = {}): Promise<boolean> {
    const scopes = (await this.grantsFor(userId)).roles.get(roleCode) ?? [];
    return scopes.some((s) => covers(s, target));
  }

  async permissionCodes(userId: string): Promise<string[]> {
    return [...(await this.grantsFor(userId)).perms.keys()].sort();
  }
}

function push(m: Map<string, Scope[]>, k: string, s: Scope) {
  const arr = m.get(k);
  if (arr) arr.push(s);
  else m.set(k, [s]);
}

/** A target with no entity/location (a master record) is covered by any scope. */
export function covers(s: Scope, t: Target): boolean {
  if (s.type === 'global') return true;
  if (!t.legalEntityId && !t.locationId) return true;
  if (s.type === 'legal_entity') return t.legalEntityId === s.id;
  return t.locationId === s.id;
}

/** SQL fragment for list queries: "(le_col = ANY($n) OR loc_col = ANY($m))", or TRUE for global scope. */
export function scopeSql(
  f: ScopeFilter,
  leCol: string | null,
  locCol: string | null,
  params: unknown[],
): string {
  if (f.all) return 'TRUE';
  const parts: string[] = [];
  if (leCol && f.legalEntityIds.length) {
    params.push(f.legalEntityIds);
    parts.push(`${leCol} = ANY($${params.length}::uuid[])`);
  }
  if (locCol && f.locationIds.length) {
    params.push(f.locationIds);
    parts.push(`${locCol} = ANY($${params.length}::uuid[])`);
  }
  return parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
}
