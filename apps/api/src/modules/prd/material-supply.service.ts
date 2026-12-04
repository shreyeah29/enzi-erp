import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Db } from '../../platform/db/db.js';
import { getRow, insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { StockService } from '../inv/index.js';
import { MaterialService } from '../pim/index.js';
import { PoService, SupplierService } from '../src/index.js';
import type * as S from './prd.schemas.js';
import { issueLifecycle, todayIst, type IssueStatus } from './prd.rules.js';

export const ISSUE_SUBJECT = 'prd.material_issue';
export const CONSUMPTION_SUBJECT = 'prd.material_consumption';

/** Number series document type for material issues (configure per legal entity and fiscal year). */
export const ISSUE_DOC_TYPE = 'MATERIAL_ISSUE';

/** PO statuses in which materials may be supplied to the factory. */
const OPEN_FOR_SUPPLY = ['approved', 'issued', 'in_production', 'partially_shipped'];

interface IssueRow {
  id: string;
  po_id: string;
  issue_no: string | null;
  legal_entity_id: string;
  owner_legal_entity_id: string;
  from_location_id: string;
  to_location_id: string;
  issue_date: string;
  status: IssueStatus;
}
interface IssueLineRow {
  id: string;
  line_no: number;
  material_id: string;
  qty: string;
  uom: string;
  base_uom: string;
  qty_base: string;
}
interface PoView {
  id: string;
  poNo: string;
  supplierId: string;
  legalEntityId: string;
  status: string;
}

/**
 * Material supply (spec §4.6 "Material supply", §5.9): ENZI-owned fabric and trims issued to a factory move to the
 * factory's supplier-site location (INV `issue_to_factory`); the factory's consumption and waste are recorded against
 * the PO (INV `consumption_at_factory`). The balance left at the factory stays visible as supplier-site stock.
 */
@Injectable()
export class MaterialSupplyService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(PoService) private readonly pos: PoService,
    @Inject(SupplierService) private readonly suppliers: SupplierService,
    @Inject(MaterialService) private readonly materials: MaterialService,
    @Inject(StockService) private readonly stock: StockService,
  ) {}

  private async po(poId: string, permission: string): Promise<PoView> {
    const po = (await this.pos.getPo(poId)) as unknown as PoView;
    await this.access.assert(permission, { legalEntityId: po.legalEntityId });
    return po;
  }

  private async baseQty(materialId: string, qty: string, uom: string) {
    const [m] = await this.materials.materialInfo([materialId]);
    if (!m) throw AppError.notFound('Material', materialId);
    const baseUom = (m as { baseUom: string }).baseUom;
    const base = await this.org.convertQty(qty, uom, baseUom, materialId);
    return { baseUom, qtyBase: base.toFixed(3) };
  }

  // ======================================================================================
  // issues
  // ======================================================================================
  async createIssue(v: z.infer<typeof S.MaterialIssueIn>) {
    return this.db.tx(async () => {
      const po = await this.po(v.poId, 'prd.material.manage');
      if (!OPEN_FOR_SUPPLY.includes(po.status))
        throw AppError.rule('PRD_PO_NOT_OPEN', `Materials cannot be issued against a ${po.status} PO`);
      const to = await this.org.location(v.toLocationId);
      const site = await this.suppliers.siteByLocation(v.toLocationId);
      if (to.type !== 'supplier_site' || !site || site.supplier_id !== po.supplierId)
        throw AppError.rule(
          'PRD_ISSUE_TO_WRONG_SITE',
          "Materials go to a material-holding site of the PO's supplier",
        );
      if (v.fromLocationId === v.toLocationId)
        throw AppError.badRequest('PRD_ISSUE_SAME_LOCATION', 'From and to locations must differ');
      const from = await this.org.location(v.fromLocationId);
      if (from.status !== 'active' || !['warehouse', 'supplier_site'].includes(from.type))
        throw AppError.rule(
          'PRD_ISSUE_FROM_LOCATION',
          'Materials are issued from a warehouse or a mill site',
        );

      const issue = await insertRow<IssueRow>(this.db, 'prd.material_issue', {
        poId: po.id,
        legalEntityId: po.legalEntityId,
        // [ASM] The material keeps its owner: whoever owns it at the issuing location (spec §5.10 "owner of material").
        ownerLegalEntityId: from.legalEntityId,
        fromLocationId: from.id,
        toLocationId: to.id,
        issueDate: v.issueDate ?? todayIst(),
        notes: v.notes,
      });
      for (const [i, l] of v.lines.entries())
        await insertRow(this.db, 'prd.material_issue_line', {
          issueId: issue.id,
          lineNo: i + 1,
          materialId: l.materialId,
          qty: l.qty,
          uom: l.uom,
          ...(await this.baseQty(l.materialId, l.qty, l.uom)),
        });
      await this.audit.record({
        action: 'create',
        subjectType: ISSUE_SUBJECT,
        subjectId: issue.id,
        after: issue,
      });
      return this.view(issue.id);
    });
  }

  private async lockIssue(id: string, permission: string) {
    const issue = await lockRow<IssueRow>(this.db, 'prd.material_issue', id, 'Material issue');
    await this.access.assert(permission, { legalEntityId: issue.legal_entity_id });
    return issue;
  }

  /** Issue: number the document and post `issue_to_factory` (- from, + supplier site) for every line. */
  async issue(id: string) {
    return this.db.tx(async () => {
      const issue = await this.lockIssue(id, 'prd.material.manage');
      const r = issueLifecycle.transition(issue.status, 'issue');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      const lines = await this.lines(id);
      const issueNo = await this.numbering.next(ISSUE_DOC_TYPE, {
        legalEntityId: issue.legal_entity_id,
        date: issue.issue_date,
      });
      const movements = lines.flatMap((l) => [
        {
          movementType: 'issue_to_factory' as const,
          materialId: l.material_id,
          locationId: issue.from_location_id,
          stockStatus: 'available' as const,
          ownerLegalEntityId: issue.owner_legal_entity_id,
          qty: Decimal.of(l.qty_base).neg(),
          sourceType: ISSUE_SUBJECT,
          sourceId: id,
          sourceLineId: l.id,
          businessDate: issue.issue_date,
        },
        {
          movementType: 'issue_to_factory' as const,
          materialId: l.material_id,
          locationId: issue.to_location_id,
          stockStatus: 'available' as const,
          ownerLegalEntityId: issue.owner_legal_entity_id,
          qty: l.qty_base,
          sourceType: ISSUE_SUBJECT,
          sourceId: id,
          sourceLineId: l.id,
          businessDate: issue.issue_date,
        },
      ]);
      await this.stock.postMovements(movements);
      await updateRow(this.db, 'prd.material_issue', id, {
        status: r.value,
        issueNo,
        issuedAt: new Date(),
      });
      await this.audit.record({
        action: 'state_change',
        subjectType: ISSUE_SUBJECT,
        subjectId: id,
        before: { status: issue.status },
        after: { status: r.value, issueNo },
      });
      await this.outbox.publish('prd.material.issued', ISSUE_SUBJECT, id, {
        issueId: id,
        issueNo,
        poId: issue.po_id,
        fromLocationId: issue.from_location_id,
        toLocationId: issue.to_location_id,
        ownerLegalEntityId: issue.owner_legal_entity_id,
        lines: lines.map((l) => ({ materialId: l.material_id, qty: l.qty_base, uom: l.base_uom })),
      });
      return this.view(id);
    });
  }

  async cancel(id: string) {
    return this.db.tx(async () => {
      const issue = await this.lockIssue(id, 'prd.material.manage');
      const r = issueLifecycle.transition(issue.status, 'cancel');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      await updateRow(this.db, 'prd.material_issue', id, { status: r.value });
      await this.audit.record({
        action: 'state_change',
        subjectType: ISSUE_SUBJECT,
        subjectId: id,
        before: { status: issue.status },
        after: { status: r.value },
      });
      return this.view(id);
    });
  }

  private lines(issueId: string) {
    return this.db.query<IssueLineRow>(
      `SELECT * FROM prd.material_issue_line WHERE issue_id = $1 ORDER BY line_no`,
      [issueId],
    );
  }

  private async view(id: string) {
    const issue = await getRow(this.db, 'prd.material_issue', id, 'Material issue');
    const lines = await this.withMaterial((await this.lines(id)).map((l) => toApi(l)));
    return { ...toApi(issue), lines };
  }

  async get(id: string) {
    const issue = await getRow<IssueRow>(this.db, 'prd.material_issue', id, 'Material issue');
    await this.access.assert('prd.view', { legalEntityId: issue.legal_entity_id });
    return this.view(id);
  }

  async listIssues(q: z.infer<typeof S.MaterialIssueQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('prd.view'), 'i.legal_entity_id', null, p)];
    if (q.poId) where.push(`i.po_id = $${p.push(q.poId)}`);
    if (q.status) where.push(`i.status = $${p.push(q.status)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT i.*, (SELECT count(*)::int FROM prd.material_issue_line l WHERE l.issue_id = i.id) AS line_count
         FROM prd.material_issue i WHERE ${where.join(' AND ')} ORDER BY i.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  /** Adds material code and name from PIM. */
  private async withMaterial<T extends { materialId?: unknown }>(rows: T[]) {
    const ids = [...new Set(rows.map((r) => r.materialId as string))];
    const info = new Map(
      (await this.materials.materialInfo(ids)).map((m) => [m.id as string, m as Record<string, unknown>]),
    );
    return rows.map((r) => ({
      ...r,
      materialCode: info.get(r.materialId as string)?.materialCode ?? null,
      materialName: info.get(r.materialId as string)?.name ?? null,
    }));
  }

  // ======================================================================================
  // consumption at the factory
  // ======================================================================================
  /**
   * Factory consumption and waste for a PO (OD-33: norms not decided, so no norm check). Cannot exceed what was issued
   * to this PO and not yet reported [ASM]; posts `consumption_at_factory` from the supplier-site location.
   */
  async recordConsumption(v: z.infer<typeof S.ConsumptionIn>) {
    return this.db.tx(async () => {
      const po = await this.po(v.poId, 'prd.material.manage');
      const qty = Decimal.of(v.qtyConsumed).add(v.qtyWasted).toFixed(3);
      const { baseUom, qtyBase } = await this.baseQty(v.materialId, qty, v.uom);
      // Lock the PO's issues of this material so concurrent reports cannot both pass the balance check.
      const issued = await this.db.query<{
        to_location_id: string;
        owner_legal_entity_id: string;
        qty: string;
      }>(
        `SELECT i.to_location_id, i.owner_legal_entity_id, sum(l.qty_base)::text AS qty
         FROM prd.material_issue i JOIN prd.material_issue_line l ON l.issue_id = i.id
         WHERE i.po_id = $1 AND l.material_id = $2 AND i.status = 'issued'
         GROUP BY i.to_location_id, i.owner_legal_entity_id ORDER BY sum(l.qty_base) DESC`,
        [po.id, v.materialId],
      );
      if (!issued.length)
        throw AppError.rule(
          'PRD_MATERIAL_NOT_ISSUED',
          'This material was not issued to the factory for this PO',
        );
      await this.db.query(`SELECT 1 FROM prd.material_issue WHERE po_id = $1 FOR UPDATE`, [po.id]);
      const site = issued[0]!;
      const used = await this.db.one<{ q: string }>(
        `SELECT coalesce(sum(qty_base), 0)::text AS q FROM prd.material_consumption WHERE po_id = $1 AND material_id = $2`,
        [po.id, v.materialId],
      );
      const balance = Decimal.sum(issued.map((i) => i.qty)).sub(used!.q);
      if (Decimal.of(qtyBase).gt(balance))
        throw AppError.rule('PRD_CONSUMPTION_EXCEEDS_ISSUED', 'More than the balance issued for this PO', {
          balance: balance.toFixed(3),
          uom: baseUom,
          requested: qtyBase,
        });
      const row = await insertRow<{ id: string }>(this.db, 'prd.material_consumption', {
        poId: po.id,
        materialId: v.materialId,
        legalEntityId: po.legalEntityId,
        locationId: site.to_location_id,
        ownerLegalEntityId: site.owner_legal_entity_id,
        qtyConsumed: v.qtyConsumed,
        qtyWasted: v.qtyWasted,
        uom: v.uom,
        baseUom,
        qtyBase,
        reportedOn: v.reportedOn,
        remarks: v.remarks,
      });
      await this.stock.post({
        movementType: 'consumption_at_factory',
        materialId: v.materialId,
        locationId: site.to_location_id,
        stockStatus: 'available',
        ownerLegalEntityId: site.owner_legal_entity_id,
        qty: Decimal.of(qtyBase).neg(),
        sourceType: CONSUMPTION_SUBJECT,
        sourceId: row.id,
        businessDate: v.reportedOn,
      });
      await this.audit.record({
        action: 'create',
        subjectType: CONSUMPTION_SUBJECT,
        subjectId: row.id,
        after: row,
      });
      return toApi(row);
    });
  }

  async listConsumption(q: z.infer<typeof S.ConsumptionQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('prd.view'), 'c.legal_entity_id', null, p)];
    if (q.poId) where.push(`c.po_id = $${p.push(q.poId)}`);
    return this.withMaterial(
      toApiAll(
        await this.db.query(
          `SELECT c.* FROM prd.material_consumption c WHERE ${where.join(' AND ')}
           ORDER BY c.reported_on DESC, c.created_at DESC LIMIT 500`,
          p,
        ),
      ),
    );
  }

  /** Report: fabric balance at factories (§4.6 (e)), per PO and material, in the base unit. */
  async balances(q: z.infer<typeof S.ConsumptionQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('prd.view'), 'x.legal_entity_id', null, p)];
    if (q.poId) where.push(`x.po_id = $${p.push(q.poId)}`);
    return this.withMaterial(
      toApiAll(
        await this.db.query(
          `WITH issued AS (
           SELECT i.po_id, i.legal_entity_id, i.to_location_id AS location_id, l.material_id, l.base_uom,
             sum(l.qty_base) AS qty_issued
           FROM prd.material_issue i JOIN prd.material_issue_line l ON l.issue_id = i.id WHERE i.status = 'issued'
           GROUP BY 1,2,3,4,5),
         used AS (
           SELECT po_id, location_id, material_id, sum(qty_base) AS qty_used
           FROM prd.material_consumption GROUP BY 1,2,3)
         SELECT x.po_id, x.legal_entity_id, x.location_id, x.material_id, x.base_uom AS uom, x.qty_issued,
           coalesce(u.qty_used, 0) AS qty_consumed_or_wasted, x.qty_issued - coalesce(u.qty_used, 0) AS qty_balance
         FROM issued x
         LEFT JOIN used u ON u.po_id = x.po_id AND u.material_id = x.material_id AND u.location_id = x.location_id
         WHERE ${where.join(' AND ')} ORDER BY x.po_id, x.material_id`,
          p,
        ),
      ),
    );
  }
}
