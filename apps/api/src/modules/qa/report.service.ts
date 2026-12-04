import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { Db } from '../../platform/db/db.js';
import { toApiAll } from '../../platform/db/sql.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import type * as S from './qa.schemas.js';

type Range = z.infer<typeof S.ReportQuery>;

/** QA reports (spec §4.5(e)). All read QA's own tables only and respect the caller's legal-entity scope. */
@Injectable()
export class QaReportService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private async where(q: Range, p: unknown[], dateCol = 'i.performed_at') {
    const w = [
      scopeSql(await this.access.scopeFilter('qa.inspection.view'), 'i.legal_entity_id', 'i.location_id', p),
    ];
    if (q.from) w.push(`${dateCol} >= $${p.push(q.from)}::date`);
    if (q.to) w.push(`${dateCol} < $${p.push(q.to)}::date + 1`);
    return w.join(' AND ');
  }

  /** Pass rate by supplier and style (first-time results, re-inspections excluded). */
  async passRate(q: Range) {
    const p: unknown[] = [];
    const w = await this.where(q, p);
    return toApiAll(
      await this.db.query(
        `SELECT i.supplier_id, l.style_id, count(DISTINCT i.id)::int AS inspections,
           count(DISTINCT i.id) FILTER (WHERE i.result = 'pass')::int AS passed,
           round(100.0 * count(DISTINCT i.id) FILTER (WHERE i.result = 'pass') / nullif(count(DISTINCT i.id), 0), 1) AS pass_rate_pct
         FROM qa.inspection i JOIN qa.inspection_lot l ON l.inspection_id = i.id
         WHERE ${w} AND i.result <> 'pending' AND i.inspection_type <> 're_inspection'
         GROUP BY i.supplier_id, l.style_id ORDER BY pass_rate_pct NULLS LAST, inspections DESC`,
        p,
      ),
    );
  }

  /** Defect Pareto: defects by type, largest first, with the cumulative share. Measurement defects included. */
  async defectPareto(q: Range) {
    const p: unknown[] = [];
    const w = await this.where(q, p);
    return toApiAll(
      await this.db.query(
        `WITH d AS (
           SELECT t.code, t.name, sum(r.qty)::int AS qty FROM qa.defect_record r
           JOIN qa.inspection i ON i.id = r.inspection_id JOIN qa.defect_type t ON t.id = r.defect_type_id
           WHERE ${w} AND i.status IN ('submitted','closed') GROUP BY t.code, t.name
           UNION ALL
           SELECT t.code, t.name, sum(i.measurement_defects)::int FROM qa.inspection i
           JOIN qa.defect_type t ON t.is_measurement
           WHERE ${w} AND i.status IN ('submitted','closed') AND i.measurement_defects > 0 GROUP BY t.code, t.name
         )
         SELECT code, name, qty, round(100.0 * sum(qty) OVER (ORDER BY qty DESC, code) / nullif(sum(qty) OVER (), 0), 1) AS cumulative_pct
         FROM d ORDER BY qty DESC, code`,
        p,
      ),
    );
  }

  /** Open failures and their disposition (failed and not yet closed, or special use awaiting approval). */
  async openFailures() {
    const p: unknown[] = [];
    const w = await this.where({}, p);
    return toApiAll(
      await this.db.query(
        `SELECT i.id, i.inspection_no, i.inspection_type, i.po_id, i.supplier_id, i.performed_at, i.lot_qty,
           i.critical_count, i.major_count, i.minor_count, d.outcome AS disposition, d.status AS disposition_status
         FROM qa.inspection i LEFT JOIN qa.disposition d ON d.inspection_id = i.id
         WHERE ${w} AND i.result = 'fail' AND i.status = 'submitted' ORDER BY i.performed_at`,
        p,
      ),
    );
  }

  /** Re-inspection backlog: rework dispositions with no re-inspection yet, and re-inspections not yet submitted. */
  async reInspectionBacklog() {
    const p: unknown[] = [];
    const w = await this.where({}, p);
    return toApiAll(
      await this.db.query(
        `SELECT i.id, i.inspection_no, i.po_id, i.supplier_id, d.decided_at AS rework_decided_at,
           c.id AS re_inspection_id, c.inspection_no AS re_inspection_no, c.status AS re_inspection_status,
           c.inspector_user_id, c.scheduled_on
         FROM qa.inspection i JOIN qa.disposition d ON d.inspection_id = i.id AND d.outcome = 'rework'
         LEFT JOIN qa.inspection c ON c.parent_inspection_id = i.id AND c.status <> 'cancelled'
         WHERE ${w} AND (c.id IS NULL OR c.status IN ('planned','in_progress'))
         ORDER BY d.decided_at`,
        p,
      ),
    );
  }

  /** Inspector utilisation: submitted inspections per inspector and kind (feeds per-visit fees in HR). */
  async inspectorUtilisation(q: Range) {
    const p: unknown[] = [];
    const w = await this.where(q, p);
    return toApiAll(
      await this.db.query(
        `SELECT i.inspector_user_id, u.display_name AS inspector_name, i.inspector_kind,
           count(*)::int AS inspections, count(DISTINCT i.performed_at::date)::int AS inspection_days,
           sum(coalesce(i.sample_inspected, i.sample_size))::int AS units_inspected
         FROM qa.inspection i JOIN iam."user" u ON u.id = i.inspector_user_id
         WHERE ${w} AND i.status IN ('submitted','closed')
         GROUP BY i.inspector_user_id, u.display_name, i.inspector_kind ORDER BY inspections DESC`,
        p,
      ),
    );
  }
}
