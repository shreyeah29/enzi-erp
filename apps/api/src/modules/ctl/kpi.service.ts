import { StateMachine } from '@enzi/domain-kernel';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import type * as S from './ctl.schemas.js';

type KpiStatus = 'draft' | 'default' | 'approved' | 'retired';
const KpiMachine = new StateMachine<KpiStatus, 'approve' | 'retire'>('KPI definition', {
  approve: { from: ['draft'], to: 'approved' },
  retire: { from: ['default', 'approved'], to: 'retired' },
});

interface KpiRow {
  id: string;
  code: string;
  version: number;
  name: string;
  sql_view: string;
  definition_text: string;
  params: Record<string, unknown>;
  status: KpiStatus;
  created_by: string | null;
}

export interface ActiveKpi {
  code: S.KpiCode;
  version: number;
  sqlView: string;
  params: Record<string, unknown>;
  approved: boolean;
}

/**
 * KPI definitions with versioned formulas (spec §4.18 [ARCH], §7.10, OD-39). The seeded rows carry the §12.5 defaults
 * (status `default`) until the Founder approves a definition. A change is a new draft version; approving it retires
 * the version in force, so earlier numbers stay reproducible from their version.
 */
@Injectable()
export class KpiService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list() {
    return toApiAll(await this.db.query(`SELECT * FROM ctl.kpi_definition ORDER BY code, version DESC`));
  }

  async versions(code: S.KpiCode) {
    const rows = await this.db.query(
      `SELECT * FROM ctl.kpi_definition WHERE code = $1 ORDER BY version DESC`,
      [code],
    );
    if (!rows.length) throw AppError.notFound('KPI definition', code);
    return toApiAll(rows);
  }

  /** The definition in force per KPI (approved, else the spec default). */
  async active(): Promise<Map<S.KpiCode, ActiveKpi>> {
    const rows = await this.db.query<KpiRow>(
      `SELECT * FROM ctl.kpi_definition WHERE status IN ('default','approved')`,
    );
    return new Map(
      rows.map((r) => [
        r.code as S.KpiCode,
        {
          code: r.code as S.KpiCode,
          version: r.version,
          sqlView: r.sql_view,
          params: r.params ?? {},
          approved: r.status === 'approved',
        },
      ]),
    );
  }

  /** Propose a new version (draft). The formula view stays the same; parameters and the text change. */
  async propose(code: S.KpiCode, v: z.infer<typeof S.KpiProposeIn>) {
    return this.db.tx(async () => {
      const cur = await this.db.one<KpiRow>(
        `SELECT * FROM ctl.kpi_definition WHERE code = $1 ORDER BY version DESC LIMIT 1 FOR UPDATE`,
        [code],
      );
      if (!cur) throw AppError.notFound('KPI definition', code);
      if (cur.status === 'draft')
        throw AppError.rule('CTL_KPI_DRAFT_PENDING', `Version ${cur.version} of ${code} is still a draft`);
      const row = await insertRow<KpiRow>(this.db, 'ctl.kpi_definition', {
        code,
        version: cur.version + 1,
        name: v.name ?? cur.name,
        sqlView: cur.sql_view,
        definitionText: v.definitionText,
        params: v.params ?? cur.params,
        status: 'draft',
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'ctl.kpi_definition',
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  /** Approve a draft (OD-39: the Founder). Maker and checker differ. The version in force is retired. */
  async approve(code: S.KpiCode, version: number) {
    return this.db.tx(async () => {
      const row = await this.db.one<KpiRow>(
        `SELECT * FROM ctl.kpi_definition WHERE code = $1 AND version = $2 FOR UPDATE`,
        [code, version],
      );
      if (!row) throw AppError.notFound('KPI definition', `${code} v${version}`);
      const to = KpiMachine.transition(row.status, 'approve');
      if (!to.ok) throw AppError.rule(to.code, to.message, to.details);
      const me = RequestContext.userId();
      if (me && row.created_by === me)
        throw AppError.rule(
          'SOD_MAKER_CHECKER',
          'The person who proposed a KPI definition cannot approve it',
        );
      const prev = await this.db.one<KpiRow>(
        `SELECT * FROM ctl.kpi_definition WHERE code = $1 AND status IN ('default','approved') FOR UPDATE`,
        [code],
      );
      if (prev) {
        const r = KpiMachine.transition(prev.status, 'retire');
        if (!r.ok) throw AppError.rule(r.code, r.message);
        await updateRow(this.db, 'ctl.kpi_definition', prev.id, { status: r.value });
      }
      const out = await updateRow(this.db, 'ctl.kpi_definition', row.id, {
        status: to.value,
        approvedBy: me,
        approvedAt: new Date(),
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: 'ctl.kpi_definition',
        subjectId: row.id,
        before: { status: row.status, retired: prev?.version ?? null },
        after: { status: to.value },
      });
      return toApi(out);
    });
  }
}
