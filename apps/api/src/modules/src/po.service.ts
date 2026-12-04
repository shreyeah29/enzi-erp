import { Inject, Injectable } from '@nestjs/common';
import { Decimal, StateMachine, uuidv7 } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { MessagingService } from '../../platform/msg/messaging.service.js';
import { NumberingService } from '../../platform/numbering/numbering.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { ApprovalService, type ApprovalOutcome } from '../../platform/wf/approval.service.js';
import { MaterialService, StyleService } from '../pim/index.js';
import { ContractService } from './contract.service.js';
import { renderPoDocument } from './po-document.js';
import type * as S from './src.schemas.js';
import { SupplierService } from './supplier.service.js';

export type PoStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'issued'
  | 'in_production'
  | 'partially_shipped'
  | 'shipped'
  | 'closed'
  | 'cancelled';
type PoAction =
  | 'submit'
  | 'approve'
  | 'reject'
  | 'issue'
  | 'start_production'
  | 'ship_partial'
  | 'ship_full'
  | 'close'
  | 'cancel';

/** PO lifecycle, spec §5.7.1. */
export const poLifecycle = new StateMachine<PoStatus, PoAction>('purchase_order', {
  submit: { from: ['draft'], to: 'pending_approval' },
  approve: { from: ['pending_approval'], to: 'approved' },
  reject: { from: ['pending_approval'], to: 'draft' },
  issue: { from: ['approved'], to: 'issued' },
  start_production: { from: ['issued'], to: 'in_production' },
  ship_partial: { from: ['issued', 'in_production', 'partially_shipped'], to: 'partially_shipped' },
  ship_full: { from: ['issued', 'in_production', 'partially_shipped'], to: 'shipped' },
  close: { from: ['shipped'], to: 'closed' },
  cancel: { from: ['draft', 'approved', 'issued', 'in_production'], to: 'cancelled' },
});

/** Statuses in which an approved PO may be amended (quantities, dates, prices, added lines). */
const AMENDABLE: PoStatus[] = ['approved', 'issued', 'in_production', 'partially_shipped'];
/** Statuses in which QA may release and LGX may ship against the PO. */
const OPEN_FOR_SUPPLY: PoStatus[] = ['approved', 'issued', 'in_production', 'partially_shipped'];

export const PO_SUBJECT = 'src.purchase_order';
export const REVISION_SUBJECT = 'src.po_revision';

export interface PoRow {
  id: string;
  po_no: string;
  legal_entity_id: string;
  supplier_id: string;
  contract_id: string | null;
  po_type: 'finished_goods' | 'material' | 'service';
  sourcing_model: string | null;
  po_date: string;
  currency: string;
  currency_override: boolean;
  incoterm: string | null;
  ship_to_location_id: string;
  payment_term_id: string | null;
  ex_factory_date: string | null;
  grace_days: number;
  qty_tolerance_pct: string;
  total_amount: string;
  legacy_capture: boolean;
  revision_no: number;
  status: PoStatus;
  approval_request_id: string | null;
  approved_at: Date | null;
  issued_at: Date | null;
  document_file_id: string | null;
  created_by: string | null;
}

export interface PoLineRow {
  id: string;
  po_id: string;
  line_no: number;
  sku_id: string | null;
  style_colour_id: string | null;
  material_id: string | null;
  tech_pack_id: string | null;
  description: string | null;
  qty_ordered: string;
  uom: string;
  base_uom: string | null;
  qty_base: string | null;
  qty_conversions: Record<string, string>;
  unit_price: string;
  ex_factory_date: string | null;
  qty_tolerance_pct: string;
  qty_released: string;
  qty_shipped: string;
  qty_received: string;
  qty_cancelled: string;
  status: string;
}

interface RevisionRow {
  id: string;
  po_id: string;
  revision_no: number;
  change_type: 'qty' | 'date' | 'price' | 'line_add' | 'cancel' | 'header';
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  status: string;
  requested_by: string | null;
}

/** Released / shipped / received quantity hooks for QA, LGX and WMS. `source` makes each call idempotent. */
export interface QtySource {
  type: string;
  id: string;
}

/**
 * Resolves the released tech pack for a style colour (DEV registers it; spec §6.3 "tech pack released").
 * Returns null when no released version exists.
 */
export type TechPackResolver = (styleColourId: string) => Promise<{ techPackId: string } | null>;

/** Material quantities are also shown in these units when the material has factors for them (AC-10). */
const MATERIAL_DISPLAY_UOMS = ['M', 'KG', 'ROLL', 'YD'];

/**
 * Purchase orders (spec §4.4, §5.7, §6.3). Public API for PRD, QA, LGX, WMS and FIN: getPo, linesByPo, line,
 * deliveryTerms, recordReleased, recordShipped, recordReceived, releasedQty, assertShippable, markInProduction, close.
 */
@Injectable()
export class PoService {
  private techPackResolver: TechPackResolver | undefined;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(ApprovalService) private readonly approvals: ApprovalService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(NumberingService) private readonly numbering: NumberingService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(MessagingService) private readonly messaging: MessagingService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(MaterialService) private readonly materials: MaterialService,
    @Inject(SupplierService) private readonly suppliers: SupplierService,
    @Inject(ContractService) private readonly contracts: ContractService,
  ) {}

  /** DEV calls this in onModuleInit once tech packs exist. Until then FG lines carry no tech pack [ASM]. */
  registerTechPackResolver(fn: TechPackResolver) {
    this.techPackResolver = fn;
  }

  // ======================================================================================
  // reads
  // ======================================================================================
  async list(q: z.infer<typeof S.PoListQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('src.po.view'), 'po.legal_entity_id', null, p)];
    if (q.status) where.push(`po.status = ANY($${p.push(q.status.split(','))}::text[])`);
    if (q.supplierId) where.push(`po.supplier_id = $${p.push(q.supplierId)}`);
    if (q.poType) where.push(`po.po_type = $${p.push(q.poType)}`);
    if (q.search) where.push(`po.po_no ILIKE '%' || $${p.push(q.search)} || '%'`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT po.*, s.supplier_code, s.legal_name AS supplier_name,
           (SELECT count(*)::int FROM src.po_line l WHERE l.po_id = po.id) AS line_count
         FROM src.purchase_order po JOIN src.supplier s ON s.id = po.supplier_id
         WHERE ${where.join(' AND ')} ORDER BY po.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  private async row(id: string): Promise<PoRow> {
    const r = await this.db.one<PoRow>(`SELECT * FROM src.purchase_order WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Purchase order', id);
    return r;
  }

  /** PO header with lines (public API). */
  async getPo(id: string) {
    const po = await this.row(id);
    const lines = await this.linesByPo(id);
    return {
      ...toApi(po),
      allowedActions: poLifecycle.allowedActions(po.status),
      lines,
    };
  }

  /** HTTP read: scoped by legal entity. */
  async getForUser(id: string) {
    const po = await this.row(id);
    await this.access.assert('src.po.view', { legalEntityId: po.legal_entity_id });
    const revisions = await this.revisions(id);
    return { ...(await this.getPo(id)), revisions };
  }

  async linesByPo(poId: string) {
    return toApiAll(
      await this.db.query(
        `SELECT l.*, k.sku_code, z.code AS size_code, z.sort_order AS size_sort, x.code AS style_colour_code, x.style_id,
           m.material_code, m.name AS material_name,
           greatest(l.qty_ordered - l.qty_cancelled - l.qty_shipped, 0) AS qty_open,
           greatest(l.qty_released - l.qty_shipped, 0) AS qty_shippable
         FROM src.po_line l LEFT JOIN pim.sku k ON k.id = l.sku_id LEFT JOIN pim.size z ON z.id = k.size_id
         LEFT JOIN pim.style_colour x ON x.id = l.style_colour_id LEFT JOIN pim.material m ON m.id = l.material_id
         WHERE l.po_id = $1 ORDER BY l.line_no`,
        [poId],
      ),
    );
  }

  /** One PO line with its PO header fields that downstream modules need. */
  async line(poLineId: string) {
    const l = await this.db.one(
      `SELECT l.*, po.po_no, po.status AS po_status, po.supplier_id, po.legal_entity_id, po.ship_to_location_id, po.currency,
         po.ex_factory_date AS po_ex_factory_date, po.grace_days
       FROM src.po_line l JOIN src.purchase_order po ON po.id = l.po_id WHERE l.id = $1`,
      [poLineId],
    );
    if (!l) throw AppError.notFound('PO line', poLineId);
    return toApi(l);
  }

  /** Ex-factory date, grace and contract penalty terms (PRD: late = forecast > ex-factory + grace, §6.3). */
  async deliveryTerms(poId: string) {
    const po = await this.row(poId);
    const contract = po.contract_id ? await this.contracts.terms(po.contract_id) : null;
    return {
      poId,
      poNo: po.po_no,
      supplierId: po.supplier_id,
      exFactoryDate: po.ex_factory_date,
      graceDays: po.grace_days,
      lateAfter: po.ex_factory_date ? addDays(po.ex_factory_date, po.grace_days) : null,
      penalty: contract,
    };
  }

  async revisions(poId: string) {
    return toApiAll(
      await this.db.query(
        `SELECT r.*, rc.code AS reason_code, u.display_name AS requested_by_name FROM src.po_revision r
         LEFT JOIN org.reason_code rc ON rc.id = r.reason_code_id LEFT JOIN iam."user" u ON u.id = r.requested_by
         WHERE r.po_id = $1 ORDER BY r.revision_no`,
        [poId],
      ),
    );
  }

  // ======================================================================================
  // create and edit (draft)
  // ======================================================================================
  private async lockForWrite(id: string, permission: string): Promise<PoRow> {
    const po = await lockRow<PoRow>(this.db, 'src.purchase_order', id, 'Purchase order');
    await this.access.assert(permission, { legalEntityId: po.legal_entity_id });
    return po;
  }

  private async resolveHeader(v: z.infer<typeof S.PoIn>, opts: { legacy: boolean }) {
    const supplier = await this.suppliers.row(v.supplierId);
    if (supplier.status === 'blocked' || supplier.status === 'inactive')
      throw AppError.rule(
        'SRC_SUPPLIER_NOT_USABLE',
        `Supplier ${supplier.supplier_code} is ${supplier.status}`,
      );
    if (!opts.legacy && supplier.status !== 'approved')
      throw AppError.rule(
        'SRC_SUPPLIER_NOT_APPROVED',
        `Supplier ${supplier.supplier_code} is ${supplier.status}; approve it before raising POs`,
      );
    // Buyer entity is ENZI Singapore by default [OWN DQ 1.2, 1.9].
    const legalEntityId = v.legalEntityId ?? (await this.org.legalEntityByCode('ENZ-SG')).id;
    await this.org.legalEntity(legalEntityId);
    const currency = v.currency ?? supplier.currency;
    let graceDays = v.graceDays;
    if (v.contractId) {
      const c = await this.contracts.row(v.contractId);
      if (c.supplier_id !== supplier.id)
        throw AppError.rule('SRC_CONTRACT_SUPPLIER_MISMATCH', 'The contract belongs to another supplier');
      if (c.status !== 'active' && !opts.legacy)
        throw AppError.rule('SRC_CONTRACT_NOT_ACTIVE', `Contract ${c.contract_no} is ${c.status}`);
      graceDays ??= c.grace_days;
    }
    await this.assertShipTo(v.poType, v.shipToLocationId);
    if (v.poType !== 'service' && !v.exFactoryDate)
      throw AppError.rule('SRC_EX_FACTORY_REQUIRED', 'Goods POs need an ex-factory date');
    return {
      supplier,
      header: {
        legalEntityId,
        supplierId: supplier.id,
        contractId: v.contractId,
        poType: v.poType,
        sourcingModel: v.sourcingModel,
        poDate: v.poDate ?? todayIst(),
        currency,
        // The PO currency must equal the supplier currency unless overridden with approval (§4.4 (c)); the flag
        // travels in the PO_APPROVAL snapshot so the approver sees it.
        currencyOverride: currency !== supplier.currency,
        incoterm: v.incoterm ?? supplier.default_incoterm ?? undefined,
        shipToLocationId: v.shipToLocationId,
        paymentTermId: v.paymentTermId ?? supplier.payment_term_id ?? undefined,
        exFactoryDate: v.exFactoryDate,
        graceDays: graceDays ?? 0,
        qtyTolerancePct: v.qtyTolerancePct ?? '0',
        notes: v.notes,
      },
    };
  }

  /** Ship-to is the India warehouse for finished goods, or a supplier-site location for materials (§4.4). */
  private async assertShipTo(poType: string, locationId: string) {
    const loc = await this.org.location(locationId);
    if (poType === 'finished_goods' && loc.type !== 'warehouse')
      throw AppError.rule('SRC_SHIP_TO_INVALID', 'Finished-goods POs ship to a warehouse');
    if (
      poType === 'material' &&
      !(loc.type === 'supplier_site' && (await this.suppliers.siteByLocation(locationId)))
    )
      throw AppError.rule('SRC_SHIP_TO_INVALID', 'Material POs ship to a supplier-site location');
  }

  async create(v: z.infer<typeof S.PoIn>) {
    return this.db.tx(async () => {
      const { header } = await this.resolveHeader(v, { legacy: false });
      await this.access.assert('src.po.create', { legalEntityId: header.legalEntityId });
      const poNo = await this.numbering.next('PO', {
        legalEntityId: header.legalEntityId,
        date: header.poDate,
      });
      const po = await insertRow<PoRow>(this.db, 'src.purchase_order', { ...header, poNo, status: 'draft' });
      await this.addLinesInternal(po, v);
      await this.recomputeTotal(po.id);
      await this.audit.record({
        action: 'create',
        subjectType: PO_SUBJECT,
        subjectId: po.id,
        after: { ...v, poNo },
      });
      return this.getPo(po.id);
    });
  }

  /**
   * In-flight PO capture for go-live [ASM OD-46]: POs already placed with suppliers are entered once, flagged
   * `legacy_capture`, and start in approved / issued / in_production without the approval workflow or the
   * bulk-approval gate (their samples were approved before ENZI ERP existed). The supplier's PO number may be kept.
   */
  async captureLegacy(v: z.infer<typeof S.LegacyPoIn>) {
    return this.db.tx(async () => {
      const { header } = await this.resolveHeader(v, { legacy: true });
      await this.access.assert('src.po.legacy_capture', { legalEntityId: header.legalEntityId });
      if (
        v.legacyPoNo &&
        (await this.db.one(`SELECT 1 FROM src.purchase_order WHERE po_no = $1`, [v.legacyPoNo]))
      )
        throw AppError.conflict('SRC_PO_NO_TAKEN', `PO number ${v.legacyPoNo} exists`);
      const poNo =
        v.legacyPoNo ??
        (await this.numbering.next('PO', { legalEntityId: header.legalEntityId, date: header.poDate }));
      const po = await insertRow<PoRow>(this.db, 'src.purchase_order', {
        ...header,
        poNo,
        status: v.status,
        legacyCapture: true,
        approvedAt: new Date(),
        approvedBy: RequestContext.userId(),
        issuedAt: v.status === 'approved' ? undefined : new Date(),
      });
      const lines = await this.addLinesInternal(po, v);
      await this.recomputeTotal(po.id);
      if (v.status === 'in_production')
        await this.db.query(`UPDATE src.po_line SET status = 'in_production' WHERE po_id = $1`, [po.id]);
      await this.pimHooksOnApproval(lines);
      await this.audit.record({
        action: 'create',
        subjectType: PO_SUBJECT,
        subjectId: po.id,
        after: { ...v, poNo, legacyCapture: true },
      });
      await this.publishApproved(po.id);
      return this.getPo(po.id);
    });
  }

  async update(id: string, v: z.infer<typeof S.PoPatch>, version?: number) {
    return this.db.tx(async () => {
      const po = await this.lockForWrite(id, 'src.po.create');
      if (po.status !== 'draft')
        throw AppError.rule('SRC_PO_USE_AMEND', 'Approved POs change only through an amendment (revision)');
      const patch: Record<string, unknown> = { ...v };
      if (v.shipToLocationId) await this.assertShipTo(po.po_type, v.shipToLocationId);
      if (v.currency) {
        const s = await this.suppliers.row(po.supplier_id);
        patch.currencyOverride = v.currency !== s.currency;
      }
      if (v.contractId) {
        const c = await this.contracts.row(v.contractId);
        if (c.supplier_id !== po.supplier_id)
          throw AppError.rule('SRC_CONTRACT_SUPPLIER_MISMATCH', 'The contract belongs to another supplier');
        if (v.graceDays === undefined) patch.graceDays = c.grace_days;
      }
      const row = await updateRow<PoRow>(this.db, 'src.purchase_order', id, patch, version);
      if (v.qtyTolerancePct !== undefined)
        await this.db.query(`UPDATE src.po_line SET qty_tolerance_pct = $2 WHERE po_id = $1`, [
          id,
          v.qtyTolerancePct,
        ]);
      await this.audit.record({
        action: 'update',
        subjectType: PO_SUBJECT,
        subjectId: id,
        before: po,
        after: row,
      });
      return this.getPo(id);
    });
  }

  /** Add lines: directly while draft; after approval as a `line_add` revision that needs PO_APPROVAL again. */
  async addLines(id: string, v: z.infer<typeof S.LinesIn>) {
    return this.db.tx(async () => {
      const po = await this.lockForWrite(id, 'src.po.create');
      if (po.status === 'draft') {
        await this.addLinesInternal(po, v);
        await this.recomputeTotal(id);
        await this.audit.record({
          action: 'update',
          subjectType: PO_SUBJECT,
          subjectId: id,
          after: { addLines: v },
        });
        return this.getPo(id);
      }
      if (!AMENDABLE.includes(po.status))
        throw AppError.rule('SRC_PO_NOT_AMENDABLE', `Lines cannot be added to a ${po.status} PO`);
      await this.access.assert('src.po.submit', { legalEntityId: po.legal_entity_id });
      // Validate now (bulk approval, sizes, UOMs) so the approver sees a valid request; applied on approval.
      await this.validateLines(po, v, { gate: !po.legacy_capture });
      const { matrix, materials, services } = v;
      await this.requestRevision(po, 'line_add', {}, { matrix, materials, services }, v.reasonCode, v.note);
      return this.getPo(id);
    });
  }

  /**
   * Edit a draft line. A unit-price change needs `src.po.price.change` (Founder only, DQ 2.8, AC-08): everyone else
   * gets 403, even on a draft. Quantity and date changes after approval go through `amend`.
   */
  async updateLine(poId: string, lineId: string, v: z.infer<typeof S.LinePatch>) {
    return this.db.tx(async () => {
      const priceOnly = v.qtyOrdered === undefined && v.exFactoryDate === undefined;
      const po = await this.lockForWrite(poId, priceOnly ? 'src.po.price.change' : 'src.po.create');
      const line = await this.lockLine(poId, lineId);
      if (v.unitPrice !== undefined && !Decimal.of(v.unitPrice).eq(line.unit_price)) {
        await this.access.assert('src.po.price.change', { legalEntityId: po.legal_entity_id });
      }
      if (po.status !== 'draft') {
        if (v.qtyOrdered !== undefined || v.exFactoryDate !== undefined)
          throw AppError.rule('SRC_PO_USE_AMEND', 'Approved POs change quantities and dates through /amend');
      } else if (v.qtyOrdered !== undefined || v.exFactoryDate !== undefined) {
        const patch: Record<string, unknown> = { qtyOrdered: v.qtyOrdered, exFactoryDate: v.exFactoryDate };
        if (v.qtyOrdered !== undefined && line.material_id)
          Object.assign(patch, await this.materialQty(line.material_id, v.qtyOrdered, line.uom));
        const row = await updateRow(this.db, 'src.po_line', lineId, patch);
        await this.audit.record({
          action: 'update',
          subjectType: 'src.po_line',
          subjectId: lineId,
          before: line,
          after: row,
        });
      }
      if (v.unitPrice !== undefined && !Decimal.of(v.unitPrice).eq(line.unit_price))
        await this.changePriceInternal(po, {
          poLineId: lineId,
          unitPrice: v.unitPrice,
          reasonCode: 'NEGOTIATION',
        });
      await this.recomputeTotal(poId);
      return this.getPo(poId);
    });
  }

  async deleteLine(poId: string, lineId: string) {
    return this.db.tx(async () => {
      const po = await this.lockForWrite(poId, 'src.po.create');
      if (po.status !== 'draft')
        throw AppError.rule('SRC_PO_USE_AMEND', 'Lines of an approved PO are cancelled, not deleted');
      const line = await this.lockLine(poId, lineId);
      await this.db.query(`DELETE FROM src.po_line WHERE id = $1`, [lineId]);
      await this.recomputeTotal(poId);
      await this.audit.record({
        action: 'delete',
        subjectType: 'src.po_line',
        subjectId: lineId,
        before: line,
      });
      return this.getPo(poId);
    });
  }

  private async lockLine(poId: string, lineId: string): Promise<PoLineRow> {
    const l = await this.db.one<PoLineRow>(
      `SELECT * FROM src.po_line WHERE id = $1 AND po_id = $2 FOR UPDATE`,
      [lineId, poId],
    );
    if (!l) throw AppError.notFound('PO line', lineId);
    return l;
  }

  // ---------- line building ----------
  private async validateLines(
    po: PoRow,
    v: {
      matrix: z.infer<typeof S.MatrixLineIn>[];
      materials: z.infer<typeof S.MaterialLineIn>[];
      services: z.infer<typeof S.ServiceLineIn>[];
    },
    opts: { gate: boolean },
  ) {
    const kinds = {
      finished_goods: v.matrix.length,
      material: v.materials.length,
      service: v.services.length,
    };
    for (const [k, n] of Object.entries(kinds))
      if (n && k !== po.po_type)
        throw AppError.rule('SRC_LINE_TYPE_MISMATCH', `A ${po.po_type} PO cannot carry ${k} lines`);
    if (v.matrix.length) {
      const info = await this.styles.styleColourInfo(v.matrix.map((m) => m.styleColourId));
      if (opts.gate) this.assertBulkApproved(info);
      for (const m of v.matrix) {
        const sc = info.find((i) => i.id === m.styleColourId);
        if (!sc) throw AppError.notFound('Style colour', m.styleColourId);
        if (sc.styleStatus === 'discontinued' || sc.status === 'discontinued')
          throw AppError.rule('SRC_STYLE_DISCONTINUED', `${sc.code} is discontinued`);
      }
      return info;
    }
    return [];
  }

  private assertBulkApproved(info: { code: string; bulkApproved: boolean }[]) {
    const missing = info.filter((i) => !i.bulkApproved).map((i) => i.code);
    if (missing.length)
      throw AppError.rule(
        'SRC_STYLE_NOT_BULK_APPROVED',
        `Style colour not bulk approved (designer and founder sample approval needed): ${missing.join(', ')}`,
        { styleColours: missing },
      );
  }

  /** Material quantity in the base UOM and in display UOMs, using material-specific factors (AC-10, DQ 2.4). */
  private async materialQty(materialId: string, qty: string, uom: string) {
    const [m] = await this.materials.materialInfo([materialId]);
    if (!m) throw AppError.notFound('Material', materialId);
    const baseUom = (m as { baseUom: string }).baseUom;
    const base = await this.org.convertQty(qty, uom, baseUom, materialId);
    const conversions: Record<string, string> = {};
    for (const target of MATERIAL_DISPLAY_UOMS) {
      if (target === uom) continue;
      try {
        conversions[target] = (await this.org.convertQty(base, baseUom, target, materialId)).toFixed(3);
      } catch {
        try {
          conversions[target] = (await this.org.convertQty(qty, uom, target, materialId)).toFixed(3);
        } catch {
          /* no factor for this unit: not shown */
        }
      }
    }
    return { baseUom, qtyBase: base.toFixed(3), qtyConversions: conversions };
  }

  private async addLinesInternal(
    po: PoRow,
    v: {
      matrix: z.infer<typeof S.MatrixLineIn>[];
      materials: z.infer<typeof S.MaterialLineIn>[];
      services: z.infer<typeof S.ServiceLineIn>[];
    },
  ): Promise<PoLineRow[]> {
    const info = await this.validateLines(po, v, { gate: false }); // bulk approval is checked at submit (AC-07)
    const max = await this.db.one<{ n: number }>(
      `SELECT coalesce(max(line_no), 0)::int AS n FROM src.po_line WHERE po_id = $1`,
      [po.id],
    );
    let lineNo = max?.n ?? 0;
    const out: PoLineRow[] = [];
    const base = { poId: po.id, qtyTolerancePct: po.qty_tolerance_pct };
    for (const m of v.matrix) {
      const sc = info.find((i) => i.id === m.styleColourId)!;
      // Price is held per style colour [REF GIN-CORE-PROC-015]: all sizes share it, and an existing price stays.
      const existing = await this.db.one<{ unit_price: string }>(
        `SELECT unit_price FROM src.po_line WHERE po_id = $1 AND style_colour_id = $2 LIMIT 1`,
        [po.id, sc.id],
      );
      if (existing && !Decimal.of(existing.unit_price).eq(m.unitPrice))
        throw AppError.rule(
          'SRC_PRICE_PER_STYLE_COLOUR',
          `${sc.code} is already on this PO at ${existing.unit_price}; prices change only through change-price`,
        );
      for (const s of m.sizes) {
        const sku = sc.skus.find((k) => (s.skuId ? k.id === s.skuId : k.sizeId === s.sizeId));
        if (!sku)
          throw AppError.rule('SRC_SIZE_NOT_IN_STYLE', `Size not in the scale of ${sc.code}`, {
            styleColourId: sc.id,
            sizeId: s.sizeId,
            skuId: s.skuId,
          });
        if (sku.status !== 'active')
          throw AppError.rule('SRC_SKU_NOT_ACTIVE', `${sku.skuCode} is ${sku.status}`);
        if (await this.db.one(`SELECT 1 FROM src.po_line WHERE po_id = $1 AND sku_id = $2`, [po.id, sku.id]))
          throw AppError.rule(
            'SRC_DUPLICATE_SKU_LINE',
            `${sku.skuCode} is already on this PO; amend its quantity`,
          );
        out.push(
          await insertRow<PoLineRow>(this.db, 'src.po_line', {
            ...base,
            lineNo: ++lineNo,
            skuId: sku.id,
            styleColourId: sc.id,
            description: `${sc.styleName} ${sc.colourName} ${sku.sizeCode}`.slice(0, 200),
            qtyOrdered: s.qty,
            uom: 'PCS',
            unitPrice: m.unitPrice,
            exFactoryDate: m.exFactoryDate ?? po.ex_factory_date,
          }),
        );
      }
      // The style is now referenced by a PO and its SKUs have activity (locks code and scale, AC-04).
      await this.styles.markStyleReferenced(sc.styleId);
      await this.styles.markSkuActivity(out.filter((l) => l.style_colour_id === sc.id).map((l) => l.sku_id!));
      if (!po.sourcing_model) {
        const model = await this.suppliers.sourcingModelFor(po.supplier_id, sc.styleId);
        if (model) {
          await this.db.query(`UPDATE src.purchase_order SET sourcing_model = $2 WHERE id = $1`, [
            po.id,
            model,
          ]);
          po.sourcing_model = model;
        }
      }
    }
    for (const m of v.materials) {
      if (!(await this.db.one(`SELECT 1 FROM org.uom WHERE code = $1`, [m.uom])))
        throw AppError.notFound('UOM', m.uom);
      const [mat] = await this.materials.materialInfo([m.materialId]);
      if (!mat) throw AppError.notFound('Material', m.materialId);
      const q = await this.materialQty(m.materialId, m.qty, m.uom);
      out.push(
        await insertRow<PoLineRow>(this.db, 'src.po_line', {
          ...base,
          lineNo: ++lineNo,
          materialId: m.materialId,
          description: m.description ?? (mat as { name: string }).name,
          qtyOrdered: m.qty,
          uom: m.uom,
          ...q,
          unitPrice: m.unitPrice,
          exFactoryDate: m.exFactoryDate ?? po.ex_factory_date,
        }),
      );
    }
    for (const s of v.services) {
      out.push(
        await insertRow<PoLineRow>(this.db, 'src.po_line', {
          ...base,
          lineNo: ++lineNo,
          description: s.description,
          qtyOrdered: s.qty,
          uom: s.uom,
          unitPrice: s.unitPrice,
        }),
      );
    }
    return out;
  }

  private async recomputeTotal(poId: string) {
    await this.db.query(
      `UPDATE src.purchase_order SET total_amount = (
         SELECT coalesce(sum(round((qty_ordered - qty_cancelled) * unit_price, 4)), 0) FROM src.po_line WHERE po_id = $1)
       WHERE id = $1`,
      [poId],
    );
  }

  // ======================================================================================
  // lifecycle
  // ======================================================================================
  private async move(po: PoRow, action: PoAction, extra: Record<string, unknown> = {}) {
    const r = poLifecycle.transition(po.status, action);
    if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
    const row = await updateRow<PoRow>(this.db, 'src.purchase_order', po.id, { status: r.value, ...extra });
    await this.audit.record({
      action: 'state_change',
      subjectType: PO_SUBJECT,
      subjectId: po.id,
      before: { status: po.status },
      after: { status: r.value, action },
    });
    return row;
  }

  /** Submit for PO_APPROVAL. AC-07: every FG line's style colour must be bulk approved. */
  async submit(id: string) {
    return this.db.tx(async () => {
      const po = await this.lockForWrite(id, 'src.po.submit');
      if (po.status !== 'draft') {
        const r = poLifecycle.transition(po.status, 'submit');
        if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      }
      const lines = await this.db.query<PoLineRow>(
        `SELECT * FROM src.po_line WHERE po_id = $1 ORDER BY line_no`,
        [id],
      );
      if (!lines.length) throw AppError.rule('SRC_PO_NO_LINES', 'Add at least one line before submitting');
      const supplier = await this.suppliers.row(po.supplier_id);
      if (supplier.status !== 'approved')
        throw AppError.rule(
          'SRC_SUPPLIER_NOT_APPROVED',
          `Supplier ${supplier.supplier_code} is ${supplier.status}`,
        );
      if (po.po_type === 'finished_goods') {
        const scIds = [...new Set(lines.map((l) => l.style_colour_id!))];
        this.assertBulkApproved(await this.styles.styleColourInfo(scIds));
        await this.assignTechPacks(lines);
      }
      const prior = await this.db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM src.purchase_order WHERE supplier_id = $1 AND approved_at IS NOT NULL`,
        [po.supplier_id],
      );
      // PO_APPROVAL [ASM]: one Founder step for every PO (by value thresholds are configurable later in wf); the
      // snapshot flags new suppliers and currency overrides so the Founder sees them (§4.4 OD).
      const req = await this.approvals.request({
        policyCode: 'PO_APPROVAL',
        subjectType: PO_SUBJECT,
        subjectId: id,
        legalEntityId: po.legal_entity_id,
        snapshot: {
          poNo: po.po_no,
          poType: po.po_type,
          supplierCode: supplier.supplier_code,
          supplierName: supplier.legal_name,
          newSupplier: (prior?.n ?? 0) === 0,
          currency: po.currency,
          currencyOverride: po.currency_override,
          totalAmount: po.total_amount,
          exFactoryDate: po.ex_factory_date,
          lineCount: lines.length,
        },
        // §11.4: the PO's creator may never approve it, even if someone else submitted it.
        excludedDeciders: po.created_by ? [po.created_by] : [],
      });
      await this.move(po, 'submit', { approvalRequestId: req.id });
      return { ...(await this.getPo(id)), approvalRequestId: req.id };
    });
  }

  /** M5: what the PO approver approves: supplier, terms, dates and every line's item, quantity and price. */
  async approvalState(id: string) {
    return {
      header: await this.db.one(
        `SELECT supplier_id, legal_entity_id, po_type, currency, incoterm, ship_to_location_id, payment_term_id,
                ex_factory_date, total_amount, revision_no
         FROM src.purchase_order WHERE id = $1`,
        [id],
      ),
      lines: await this.db.query(
        `SELECT id, line_no, sku_id, style_colour_id, material_id, qty_ordered, uom, unit_price, ex_factory_date
         FROM src.po_line WHERE po_id = $1 ORDER BY line_no`,
        [id],
      ),
    };
  }

  /** M5: a revision is approved against the PO as it stood when the revision was requested. */
  async revisionApprovalState(revisionId: string) {
    const rev = await this.db.one<{ po_id: string; change_type: string; before: unknown; after: unknown }>(
      `SELECT po_id, change_type, before, after FROM src.po_revision WHERE id = $1`,
      [revisionId],
    );
    return rev ? { rev, po: await this.approvalState(rev.po_id) } : null;
  }

  private async assignTechPacks(lines: PoLineRow[]) {
    if (!this.techPackResolver) return; // [ASM] DEV not live yet: tech pack check activates when it registers
    const missing: string[] = [];
    for (const scId of new Set(lines.map((l) => l.style_colour_id!))) {
      const tp = await this.techPackResolver(scId);
      if (!tp) missing.push(scId);
      else
        await this.db.query(
          `UPDATE src.po_line SET tech_pack_id = $3 WHERE po_id = $1 AND style_colour_id = $2`,
          [lines[0]!.po_id, scId, tp.techPackId],
        );
    }
    if (missing.length)
      throw AppError.rule('SRC_TECH_PACK_NOT_RELEASED', 'No released tech pack for some style colours', {
        styleColourIds: missing,
      });
  }

  async onPoApproved(o: ApprovalOutcome) {
    const po = await lockRow<PoRow>(this.db, 'src.purchase_order', o.subjectId, 'Purchase order');
    if (po.status !== 'pending_approval') return;
    await this.move(po, 'approve', { approvedBy: o.decidedBy, approvedAt: new Date() });
    const lines = await this.db.query<PoLineRow>(`SELECT * FROM src.po_line WHERE po_id = $1`, [po.id]);
    await this.pimHooksOnApproval(lines);
    await this.renderDocument(po.id);
    await this.publishApproved(po.id);
  }

  async onPoRejected(o: ApprovalOutcome) {
    const po = await lockRow<PoRow>(this.db, 'src.purchase_order', o.subjectId, 'Purchase order');
    if (po.status !== 'pending_approval') return;
    await this.move(po, 'reject', { approvalRequestId: null });
  }

  /** First approval of a style colour locks its bulk approval in PIM; style and SKUs are marked as used. */
  private async pimHooksOnApproval(lines: PoLineRow[]) {
    const fg = lines.filter((l) => l.style_colour_id);
    if (!fg.length) return;
    const scIds = [...new Set(fg.map((l) => l.style_colour_id!))];
    await this.styles.markFirstPoApproved(scIds);
    for (const sc of await this.styles.styleColourInfo(scIds))
      await this.styles.markStyleReferenced(sc.styleId);
    await this.styles.markSkuActivity(fg.map((l) => l.sku_id!));
  }

  private async publishApproved(poId: string) {
    const po = await this.row(poId);
    const lines = await this.db.query<PoLineRow>(
      `SELECT * FROM src.po_line WHERE po_id = $1 ORDER BY line_no`,
      [poId],
    );
    await this.outbox.publish('src.po.approved', PO_SUBJECT, poId, {
      poId,
      poNo: po.po_no,
      poType: po.po_type,
      supplierId: po.supplier_id,
      legalEntityId: po.legal_entity_id,
      currency: po.currency,
      totalAmount: po.total_amount,
      exFactoryDate: po.ex_factory_date,
      graceDays: po.grace_days,
      legacyCapture: po.legacy_capture,
      lines: lines.map((l) => ({
        poLineId: l.id,
        skuId: l.sku_id,
        styleColourId: l.style_colour_id,
        materialId: l.material_id,
        qty: l.qty_ordered,
        uom: l.uom,
        unitPrice: l.unit_price,
        exFactoryDate: l.ex_factory_date,
      })),
    });
  }

  /** Send the PO document to the supplier and mark the PO issued. */
  async issue(id: string) {
    return this.db.tx(async () => {
      const po = await this.lockForWrite(id, 'src.po.submit');
      const r = poLifecycle.transition(po.status, 'issue');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      if (!po.document_file_id) await this.renderDocument(id);
      await this.move(po, 'issue', { issuedAt: new Date() });
      const emailed = await this.emailDocument(id);
      await this.outbox.publish('src.po.issued', PO_SUBJECT, id, { poId: id, poNo: po.po_no, emailed });
      return { ...(await this.getPo(id)), emailed };
    });
  }

  /** PRD: first progress update moves an issued PO into production. Idempotent. */
  async markInProduction(poId: string) {
    return this.db.tx(async () => {
      const po = await lockRow<PoRow>(this.db, 'src.purchase_order', poId, 'Purchase order');
      if (po.status !== 'issued') return false;
      await this.move(po, 'start_production');
      await this.db.query(
        `UPDATE src.po_line SET status = 'in_production' WHERE po_id = $1 AND status = 'open'`,
        [poId],
      );
      return true;
    });
  }

  /** FIN / WMS: a shipped PO closes when everything shipped was received (invoice matching is FIN's check). */
  async close(poId: string) {
    return this.db.tx(async () => {
      const po = await lockRow<PoRow>(this.db, 'src.purchase_order', poId, 'Purchase order');
      const open = await this.db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM src.po_line WHERE po_id = $1 AND qty_received < qty_shipped`,
        [poId],
      );
      if (open?.n) throw AppError.rule('SRC_PO_NOT_RECEIVED', 'Some shipped quantity is not received yet');
      await this.move(po, 'close');
      await this.db.query(
        `UPDATE src.po_line SET status = 'closed' WHERE po_id = $1 AND status <> 'cancelled'`,
        [poId],
      );
      return this.getPo(poId);
    });
  }

  // ======================================================================================
  // amendments and revisions
  // ======================================================================================
  private async nextRevisionNo(poId: string): Promise<number> {
    const r = await this.db.one<{ n: number }>(
      `SELECT coalesce(max(revision_no), 0)::int + 1 AS n FROM src.po_revision WHERE po_id = $1`,
      [poId],
    );
    return r!.n;
  }

  private async assertNoPendingRevision(poId: string) {
    const p = await this.db.one<{ id: string }>(
      `SELECT id FROM src.po_revision WHERE po_id = $1 AND status = 'pending_approval'`,
      [poId],
    );
    if (p)
      throw AppError.conflict(
        'SRC_REVISION_PENDING',
        'Another amendment of this PO is waiting for approval',
        {
          revisionId: p.id,
        },
      );
  }

  /** Revision that needs approval before it is applied (qty/date/line_add: PO_APPROVAL; price: PO_PRICE_CHANGE). */
  private async requestRevision(
    po: PoRow,
    changeType: RevisionRow['change_type'],
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    reasonCode: string | undefined,
    note: string | undefined,
    policyCode = 'PO_APPROVAL',
  ) {
    await this.assertNoPendingRevision(po.id);
    if (!reasonCode)
      throw AppError.badRequest('REASON_REQUIRED', 'Amendments of an approved PO need a reasonCode');
    const reasonId = await this.org.assertReason('po_change', reasonCode, note);
    const rev = await insertRow<RevisionRow>(this.db, 'src.po_revision', {
      poId: po.id,
      revisionNo: await this.nextRevisionNo(po.id),
      changeType,
      before,
      after,
      reasonCodeId: reasonId,
      note,
      status: 'pending_approval',
      requestedBy: RequestContext.userId(),
    });
    const req = await this.approvals.request({
      policyCode,
      subjectType: REVISION_SUBJECT,
      subjectId: rev.id,
      legalEntityId: po.legal_entity_id,
      snapshot: { poNo: po.po_no, revisionNo: rev.revision_no, changeType, before, after, reasonCode, note },
    });
    await this.db.query(`UPDATE src.po_revision SET approval_request_id = $2 WHERE id = $1`, [
      rev.id,
      req.id,
    ]);
    await this.audit.record({
      action: 'create',
      subjectType: REVISION_SUBJECT,
      subjectId: rev.id,
      after: { poId: po.id, changeType, before, after, approvalRequestId: req.id },
    });
    return rev;
  }

  /** Record an already-applied revision (price change by the Founder, cancellation). */
  private async appliedRevision(
    po: PoRow,
    changeType: RevisionRow['change_type'],
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    reasonId: string | null,
    note: string | undefined,
  ) {
    const rev = await insertRow<RevisionRow>(this.db, 'src.po_revision', {
      poId: po.id,
      revisionNo: await this.nextRevisionNo(po.id),
      changeType,
      before,
      after,
      reasonCodeId: reasonId,
      note,
      status: 'applied',
      requestedBy: RequestContext.userId(),
      appliedAt: new Date(),
    });
    if (po.status !== 'draft')
      await this.db.query(`UPDATE src.purchase_order SET revision_no = $2 WHERE id = $1`, [
        po.id,
        rev.revision_no,
      ]);
    await this.audit.record({
      action: 'create',
      subjectType: REVISION_SUBJECT,
      subjectId: rev.id,
      after: { poId: po.id, changeType, before, after },
    });
    return rev;
  }

  /**
   * `/amend` (qty/date) on an approved PO: written as a pending revision and re-approved through PO_APPROVAL
   * [ASM OD on DQ 2.8: the Sourcing Manager may propose quantity and date changes; the Founder re-approves].
   */
  async amend(id: string, v: z.infer<typeof S.AmendIn>) {
    return this.db.tx(async () => {
      const po = await this.lockForWrite(id, 'src.po.submit');
      if (po.status === 'draft')
        throw AppError.rule('SRC_PO_DRAFT_EDIT', 'Edit draft POs directly; amendments are for approved POs');
      if (!AMENDABLE.includes(po.status))
        throw AppError.rule('SRC_PO_NOT_AMENDABLE', `A ${po.status} PO cannot be amended`);
      if (!v.lines.length && !v.exFactoryDate)
        throw AppError.badRequest('NOTHING_TO_AMEND', 'Give line quantities, dates or a new ex-factory date');
      const before: Record<string, unknown> = { lines: [] as unknown[] };
      const after: Record<string, unknown> = { lines: [] as unknown[] };
      let qtyChange = false;
      for (const c of v.lines) {
        const l = await this.lockLine(id, c.poLineId);
        if (c.qtyOrdered !== undefined) {
          qtyChange = true;
          const q = Decimal.of(c.qtyOrdered);
          if (q.lt(Decimal.of(l.qty_shipped).add(l.qty_cancelled)))
            throw AppError.rule(
              'SRC_QTY_BELOW_SHIPPED',
              `Line ${l.line_no}: below the shipped and cancelled quantity`,
            );
          const maxReleasable = q.mul(Decimal.of(1).add(Decimal.of(l.qty_tolerance_pct).div(100)));
          if (maxReleasable.lt(l.qty_released))
            throw AppError.rule('SRC_QTY_BELOW_RELEASED', `Line ${l.line_no}: below the released quantity`);
        }
        (before.lines as unknown[]).push({
          poLineId: l.id,
          qtyOrdered: l.qty_ordered,
          exFactoryDate: l.ex_factory_date,
        });
        (after.lines as unknown[]).push({
          poLineId: l.id,
          qtyOrdered: c.qtyOrdered,
          exFactoryDate: c.exFactoryDate,
        });
      }
      if (v.exFactoryDate) {
        before.exFactoryDate = po.ex_factory_date;
        after.exFactoryDate = v.exFactoryDate;
      }
      const rev = await this.requestRevision(
        po,
        qtyChange ? 'qty' : 'date',
        before,
        after,
        v.reasonCode,
        v.note,
      );
      return { ...(await this.getPo(id)), pendingRevision: toApi(rev) };
    });
  }

  async onRevisionApproved(o: ApprovalOutcome) {
    const rev = await lockRow<RevisionRow>(this.db, 'src.po_revision', o.subjectId, 'PO revision');
    if (rev.status !== 'pending_approval') return;
    const po = await lockRow<PoRow>(this.db, 'src.purchase_order', rev.po_id, 'Purchase order');
    if (!AMENDABLE.includes(po.status) && po.status !== 'draft')
      throw AppError.rule('SRC_PO_NOT_AMENDABLE', `The PO is now ${po.status}`);
    const a = rev.after as {
      lines?: { poLineId: string; qtyOrdered?: string; exFactoryDate?: string; unitPrice?: string }[];
      exFactoryDate?: string;
      matrix?: z.infer<typeof S.MatrixLineIn>[];
      materials?: z.infer<typeof S.MaterialLineIn>[];
      services?: z.infer<typeof S.ServiceLineIn>[];
    };
    let eventType = 'src.po.amended';
    if (rev.change_type === 'line_add') {
      const v = { matrix: a.matrix ?? [], materials: a.materials ?? [], services: a.services ?? [] };
      await this.validateLines(po, v, { gate: !po.legacy_capture });
      const added = await this.addLinesInternal(po, v);
      await this.pimHooksOnApproval(added);
    } else if (rev.change_type === 'price') {
      eventType = 'src.po.price_changed';
      for (const l of a.lines ?? [])
        await this.db.query(
          `UPDATE src.po_line SET unit_price = $2, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
          [l.poLineId, l.unitPrice],
        );
    } else {
      for (const l of a.lines ?? []) {
        const line = await this.lockLine(po.id, l.poLineId);
        const patch: Record<string, unknown> = { qtyOrdered: l.qtyOrdered, exFactoryDate: l.exFactoryDate };
        if (l.qtyOrdered && line.material_id)
          Object.assign(patch, await this.materialQty(line.material_id, l.qtyOrdered, line.uom));
        await updateRow(this.db, 'src.po_line', l.poLineId, patch);
      }
      if (a.exFactoryDate)
        await updateRow(this.db, 'src.purchase_order', po.id, { exFactoryDate: a.exFactoryDate });
    }
    await updateRow(this.db, 'src.po_revision', rev.id, { status: 'applied', appliedAt: new Date() });
    await this.db.query(`UPDATE src.purchase_order SET revision_no = $2 WHERE id = $1`, [
      po.id,
      rev.revision_no,
    ]);
    await this.recomputeTotal(po.id);
    await this.reissueIfNeeded(po.id);
    await this.audit.record({
      action: 'state_change',
      subjectType: REVISION_SUBJECT,
      subjectId: rev.id,
      after: { status: 'applied', approvedBy: o.decidedBy },
    });
    await this.outbox.publish(eventType, PO_SUBJECT, po.id, {
      poId: po.id,
      poNo: po.po_no,
      revisionNo: rev.revision_no,
      changeType: rev.change_type,
      before: rev.before,
      after: rev.after,
    });
  }

  async onRevisionRejected(o: ApprovalOutcome) {
    const rev = await lockRow<RevisionRow>(this.db, 'src.po_revision', o.subjectId, 'PO revision');
    if (rev.status !== 'pending_approval') return;
    await updateRow(this.db, 'src.po_revision', rev.id, { status: 'rejected' });
    await this.audit.record({
      action: 'state_change',
      subjectType: REVISION_SUBJECT,
      subjectId: rev.id,
      after: { status: 'rejected', comment: o.comment },
    });
  }

  /** `/change-price`: Founder only (`src.po.price.change`, DQ 2.8, AC-08). */
  async changePrice(id: string, v: z.infer<typeof S.PriceChangeIn>) {
    return this.db.tx(async () => {
      const po = await lockRow<PoRow>(this.db, 'src.purchase_order', id, 'Purchase order');
      await this.access.assert('src.po.price.change', { legalEntityId: po.legal_entity_id });
      const out = await this.changePriceInternal(po, v);
      return { ...(await this.getPo(id)), ...out };
    });
  }

  /**
   * Price change. The permission is the control: the Founder applies it at once and a revision is written; the PO
   * document is re-issued and `src.po.price_changed` emitted (§6.3). [ASM] If a custom role ever holds the
   * permission without being FOUNDER, the change waits for PO_PRICE_CHANGE (Founder) approval instead. For finished
   * goods the price is per style colour, so every size line of that style colour changes together.
   */
  private async changePriceInternal(
    po: PoRow,
    v: { poLineId?: string; styleColourId?: string; unitPrice: string; reasonCode: string; note?: string },
  ) {
    if (['shipped', 'closed', 'cancelled', 'pending_approval'].includes(po.status))
      throw AppError.rule('SRC_PO_PRICE_LOCKED', `Prices cannot change on a ${po.status} PO`);
    let scId = v.styleColourId ?? null;
    if (v.poLineId) {
      const l = await this.lockLine(po.id, v.poLineId);
      scId = l.style_colour_id;
    }
    const lines = await this.db.query<PoLineRow>(
      scId
        ? `SELECT * FROM src.po_line WHERE po_id = $1 AND style_colour_id = $2 ORDER BY line_no FOR UPDATE`
        : `SELECT * FROM src.po_line WHERE po_id = $1 AND id = $2 FOR UPDATE`,
      [po.id, scId ?? v.poLineId],
    );
    if (!lines.length) throw AppError.notFound('PO lines for the price change');
    const changed = lines.filter((l) => !Decimal.of(l.unit_price).eq(v.unitPrice));
    if (!changed.length) return { changedLines: 0 };
    const before = {
      styleColourId: scId,
      lines: changed.map((l) => ({ poLineId: l.id, unitPrice: l.unit_price })),
    };
    const after = {
      styleColourId: scId,
      lines: changed.map((l) => ({ poLineId: l.id, unitPrice: Decimal.of(v.unitPrice).toFixed(4) })),
    };
    const userId = RequestContext.userId();
    const isFounder = userId
      ? await this.access.hasRole(userId, 'FOUNDER', { legalEntityId: po.legal_entity_id })
      : true;
    if (!isFounder && po.status !== 'draft') {
      const rev = await this.requestRevision(
        po,
        'price',
        before,
        after,
        v.reasonCode,
        v.note,
        'PO_PRICE_CHANGE',
      );
      return { changedLines: 0, pendingRevision: toApi(rev) };
    }
    const reasonId = await this.org.assertReason('po_change', v.reasonCode, v.note);
    for (const l of changed)
      await updateRow(this.db, 'src.po_line', l.id, { unitPrice: Decimal.of(v.unitPrice).toFixed(4) });
    const rev = await this.appliedRevision(po, 'price', before, after, reasonId, v.note);
    await this.recomputeTotal(po.id);
    await this.reissueIfNeeded(po.id);
    await this.outbox.publish('src.po.price_changed', PO_SUBJECT, po.id, {
      poId: po.id,
      poNo: po.po_no,
      revisionNo: rev.revision_no,
      currency: po.currency,
      lines: changed.map((l) => ({
        poLineId: l.id,
        oldUnitPrice: l.unit_price,
        newUnitPrice: Decimal.of(v.unitPrice).toFixed(4),
      })),
    });
    return { changedLines: changed.length, revision: toApi(rev) };
  }

  /** Cancel a whole PO: draft, or approved/issued/in production with nothing released or shipped (§5.7.1). */
  async cancel(id: string, v: z.infer<typeof S.CancelIn>) {
    return this.db.tx(async () => {
      const po = await this.lockForWrite(id, 'src.po.cancel');
      const r = poLifecycle.transition(po.status, 'cancel');
      if (!r.ok) throw AppError.rule(r.code, r.message, r.details);
      const q = await this.db.one<{ released: string; shipped: string }>(
        `SELECT coalesce(sum(qty_released), 0) AS released, coalesce(sum(qty_shipped), 0) AS shipped FROM src.po_line WHERE po_id = $1`,
        [id],
      );
      if (Decimal.of(q!.shipped).gt(0))
        throw AppError.rule('SRC_PO_HAS_SHIPPED_QTY', 'The PO has shipped quantity; cancel only the balance');
      if (Decimal.of(q!.released).gt(0))
        throw AppError.rule(
          'SRC_PO_HAS_RELEASED_QTY',
          'The PO has released quantity; cancel only the balance',
        );
      return this.cancelBalanceInternal(po, v, false);
    });
  }

  /** `/cancel-balance`: cancel every line's unshipped balance. With nothing shipped the PO becomes cancelled. */
  async cancelBalance(id: string, v: z.infer<typeof S.CancelIn>) {
    return this.db.tx(async () => {
      const po = await this.lockForWrite(id, 'src.po.cancel');
      if (!['approved', 'issued', 'in_production', 'partially_shipped'].includes(po.status))
        throw AppError.rule(
          'INVALID_STATE_TRANSITION',
          `purchase_order: cannot cancel the balance of a ${po.status} PO`,
        );
      return this.cancelBalanceInternal(po, v, true);
    });
  }

  private async cancelBalanceInternal(po: PoRow, v: z.infer<typeof S.CancelIn>, balanceOnly: boolean) {
    const reasonId = await this.org.assertReason('cancellation', v.reasonCode, v.note);
    await this.assertNoPendingRevision(po.id);
    if (po.status === 'pending_approval') await this.approvals.cancelPendingFor(PO_SUBJECT, po.id);
    const lines = await this.db.query<PoLineRow>(`SELECT * FROM src.po_line WHERE po_id = $1 FOR UPDATE`, [
      po.id,
    ]);
    const changes: { poLineId: string; qtyCancelled: string }[] = [];
    for (const l of lines) {
      const balance = Decimal.of(l.qty_ordered).sub(l.qty_shipped).sub(l.qty_cancelled);
      if (!balance.gt(0)) continue;
      const cancelled = Decimal.of(l.qty_cancelled).add(balance).toFixed(3);
      await updateRow(this.db, 'src.po_line', l.id, {
        qtyCancelled: cancelled,
        status: Decimal.of(l.qty_shipped).gt(0) ? 'shipped' : 'cancelled',
      });
      changes.push({ poLineId: l.id, qtyCancelled: balance.toFixed(3) });
    }
    if (po.status !== 'draft')
      await this.appliedRevision(po, 'cancel', {}, { balanceOnly, lines: changes }, reasonId, v.note);
    await this.recomputeTotal(po.id);
    const shipped = lines.some((l) => Decimal.of(l.qty_shipped).gt(0));
    const fresh = await this.row(po.id);
    if (!shipped) await this.move(fresh, 'cancel', { cancelledAt: new Date() });
    else if (fresh.status !== 'shipped') await this.move(fresh, 'ship_full');
    await this.outbox.publish('src.po.cancelled', PO_SUBJECT, po.id, {
      poId: po.id,
      poNo: po.po_no,
      balanceOnly: shipped,
      reasonCode: v.reasonCode,
      lines: changes,
    });
    return this.getPo(po.id);
  }

  // ======================================================================================
  // quantity hooks (QA released, LGX shipped, WMS received) — AC-14 is enforced here and in the DB CHECK
  // ======================================================================================
  private async movement(
    poLineId: string,
    kind: 'released' | 'shipped' | 'received',
    qty: string,
    src: QtySource,
  ) {
    const r = await this.db.one<{ id: string }>(
      `INSERT INTO src.po_line_movement (id, po_line_id, kind, qty, source_type, source_id, created_by)
       VALUES ($7, $1, $2, $3, $4, $5, $6) ON CONFLICT (po_line_id, kind, source_type, source_id) DO NOTHING RETURNING id`,
      [poLineId, kind, qty, src.type, src.id, RequestContext.userId(), uuidv7()],
    );
    return !!r;
  }

  private async lockLineWithPo(poLineId: string) {
    const l = await this.db.one<PoLineRow & { po_status: PoStatus }>(
      `SELECT l.*, po.status AS po_status FROM src.po_line l JOIN src.purchase_order po ON po.id = l.po_id
       WHERE l.id = $1 FOR UPDATE OF l, po`,
      [poLineId],
    );
    if (!l) throw AppError.notFound('PO line', poLineId);
    return l;
  }

  /** Quantity figures for one line; `shippable` = released − shipped, capped by the uncancelled order (AC-14). */
  async releasedQty(poLineId: string) {
    const l = await this.db.one<PoLineRow>(`SELECT * FROM src.po_line WHERE id = $1`, [poLineId]);
    if (!l) throw AppError.notFound('PO line', poLineId);
    return this.qtyFigures(l);
  }

  private qtyFigures(l: PoLineRow) {
    const cap = Decimal.of(l.qty_ordered)
      .sub(l.qty_cancelled)
      .mul(Decimal.of(1).add(Decimal.of(l.qty_tolerance_pct).div(100)));
    const releasedCapped = Decimal.of(l.qty_released).lt(cap) ? Decimal.of(l.qty_released) : cap;
    const shippable = releasedCapped.sub(l.qty_shipped);
    return {
      poLineId: l.id,
      qtyOrdered: l.qty_ordered,
      qtyCancelled: l.qty_cancelled,
      qtyReleased: l.qty_released,
      qtyShipped: l.qty_shipped,
      qtyReceived: l.qty_received,
      shippable: (shippable.gt(0) ? shippable : Decimal.ZERO).toFixed(3),
    };
  }

  /** LGX calls this before saving shipment lines (AC-14): no line may exceed its released, unshipped quantity. */
  async assertShippable(lines: { poLineId: string; qty: string }[]) {
    const totals = new Map<string, Decimal>();
    for (const l of lines) totals.set(l.poLineId, (totals.get(l.poLineId) ?? Decimal.ZERO).add(l.qty));
    for (const [id, qty] of totals) {
      const f = await this.releasedQty(id);
      if (qty.gt(f.shippable))
        throw AppError.rule(
          'SRC_SHIP_EXCEEDS_RELEASED',
          `Shipment quantity ${qty.toString()} exceeds the released, unshipped quantity ${f.shippable}`,
          { ...f, requested: qty.toString() },
        );
    }
  }

  /** QA: quantity released by a passed final inspection. Idempotent per source (e.g. the inspection lot). */
  async recordReleased(poLineId: string, qty: string, source: QtySource) {
    return this.db.tx(async () => {
      const l = await this.lockLineWithPo(poLineId);
      if (!OPEN_FOR_SUPPLY.includes(l.po_status))
        throw AppError.rule('SRC_PO_NOT_OPEN', `Cannot release against a ${l.po_status} PO`);
      if (!(await this.movement(poLineId, 'released', qty, source))) return this.qtyFigures(l);
      const next = Decimal.of(l.qty_released).add(qty);
      const max = Decimal.of(l.qty_ordered).mul(Decimal.of(1).add(Decimal.of(l.qty_tolerance_pct).div(100)));
      if (next.gt(max))
        throw AppError.rule(
          'SRC_RELEASE_EXCEEDS_ORDER',
          'Released quantity would exceed the ordered quantity plus tolerance',
          {
            poLineId,
            ordered: l.qty_ordered,
            tolerancePct: l.qty_tolerance_pct,
            requested: next.toString(),
          },
        );
      if (next.lt(l.qty_shipped))
        throw AppError.rule('SRC_RELEASE_BELOW_SHIPPED', 'Released would fall below shipped');
      const row = await updateRow<PoLineRow>(this.db, 'src.po_line', poLineId, {
        qtyReleased: next.toFixed(3),
      });
      await this.audit.record({
        action: 'update',
        subjectType: 'src.po_line',
        subjectId: poLineId,
        before: { qtyReleased: l.qty_released },
        after: { qtyReleased: row.qty_released, source },
      });
      return this.qtyFigures(row);
    });
  }

  /** LGX: quantity shipped (departed). Refuses more than released (AC-14). Idempotent per source shipment. */
  async recordShipped(poLineId: string, qty: string, source: QtySource) {
    return this.db.tx(async () => {
      const l = await this.lockLineWithPo(poLineId);
      if (!OPEN_FOR_SUPPLY.includes(l.po_status))
        throw AppError.rule('SRC_PO_NOT_OPEN', `Cannot ship against a ${l.po_status} PO`);
      if (!(await this.movement(poLineId, 'shipped', qty, source))) return this.qtyFigures(l);
      if (Decimal.of(qty).gt(0)) await this.assertShippable([{ poLineId, qty }]);
      const shipped = Decimal.of(l.qty_shipped).add(qty);
      if (shipped.isNegative())
        throw AppError.rule('SRC_SHIPPED_NEGATIVE', 'Shipped quantity cannot go below zero');
      const open = Decimal.of(l.qty_ordered).sub(l.qty_cancelled);
      const status = shipped.gte(open) ? 'shipped' : shipped.gt(0) ? 'partially_shipped' : l.status;
      const row = await updateRow<PoLineRow>(this.db, 'src.po_line', poLineId, {
        qtyShipped: shipped.toFixed(3),
        status,
      });
      await this.refreshHeaderShipping(l.po_id);
      await this.audit.record({
        action: 'update',
        subjectType: 'src.po_line',
        subjectId: poLineId,
        before: { qtyShipped: l.qty_shipped },
        after: { qtyShipped: row.qty_shipped, source },
      });
      return this.qtyFigures(row);
    });
  }

  /** WMS: quantity received at the destination. Cannot exceed shipped. Idempotent per source receipt. */
  async recordReceived(poLineId: string, qty: string, source: QtySource) {
    return this.db.tx(async () => {
      const l = await this.lockLineWithPo(poLineId);
      if (!(await this.movement(poLineId, 'received', qty, source))) return this.qtyFigures(l);
      const received = Decimal.of(l.qty_received).add(qty);
      if (received.gt(l.qty_shipped) || received.isNegative())
        throw AppError.rule(
          'SRC_RECEIPT_EXCEEDS_SHIPPED',
          'Received quantity cannot exceed shipped quantity',
          {
            poLineId,
            shipped: l.qty_shipped,
            requested: received.toString(),
          },
        );
      const row = await updateRow<PoLineRow>(this.db, 'src.po_line', poLineId, {
        qtyReceived: received.toFixed(3),
      });
      return this.qtyFigures(row);
    });
  }

  private async refreshHeaderShipping(poId: string) {
    const po = await lockRow<PoRow>(this.db, 'src.purchase_order', poId, 'Purchase order');
    const s = await this.db.one<{ any_shipped: boolean; all_done: boolean }>(
      `SELECT bool_or(qty_shipped > 0) AS any_shipped, bool_and(qty_shipped >= qty_ordered - qty_cancelled) AS all_done
       FROM src.po_line WHERE po_id = $1`,
      [poId],
    );
    if (!s?.any_shipped) return;
    if (s.all_done && po.status !== 'shipped') await this.move(po, 'ship_full');
    else if (!s.all_done && po.status !== 'partially_shipped') await this.move(po, 'ship_partial');
  }

  // ======================================================================================
  // document
  // ======================================================================================
  /** Render the PO document (HTML) and store it through FilesService as an attachment of the PO. */
  async renderDocument(poId: string): Promise<string> {
    const po = await this.row(poId);
    const supplier = await this.suppliers.row(po.supplier_id);
    const le = await this.org.legalEntity(po.legal_entity_id);
    const leName = await this.db.one<{ name: string }>(`SELECT name FROM org.legal_entity WHERE id = $1`, [
      le.id,
    ]);
    const loc = await this.db.one<{ code: string; name: string }>(
      `SELECT code, name FROM org.location WHERE id = $1`,
      [po.ship_to_location_id],
    );
    const term = po.payment_term_id
      ? await this.db.one<{ code: string; description: string }>(
          `SELECT code, description FROM src.payment_term WHERE id = $1`,
          [po.payment_term_id],
        )
      : null;
    const contract = po.contract_id ? await this.contracts.row(po.contract_id) : null;
    const lines = (await this.linesByPo(poId)) as unknown as {
      lineNo: number;
      skuCode: string | null;
      materialCode: string | null;
      description: string | null;
      sizeCode: string | null;
      qtyOrdered: string;
      qtyCancelled: string;
      uom: string;
      unitPrice: string;
      exFactoryDate: string | null;
      qtyConversions: Record<string, string>;
    }[];
    const html = renderPoDocument({
      poNo: po.po_no,
      revisionNo: po.revision_no,
      poDate: po.po_date,
      poType: po.po_type,
      buyer: { code: le.code, name: leName?.name ?? le.code },
      supplier: { code: supplier.supplier_code, name: supplier.legal_name, country: supplier.country_code },
      shipTo: { code: loc?.code ?? '', name: loc?.name ?? '' },
      currency: po.currency,
      incoterm: po.incoterm,
      exFactoryDate: po.ex_factory_date,
      paymentTerm: term ? `${term.code} ${term.description}` : null,
      contractNo: contract?.contract_no ?? null,
      qtyTolerancePct: Decimal.of(po.qty_tolerance_pct).toString(),
      total: Decimal.of(po.total_amount).toFixed(2),
      lines: lines.map((l) => {
        const qty = Decimal.of(l.qtyOrdered).sub(l.qtyCancelled);
        return {
          lineNo: l.lineNo,
          item: l.skuCode ?? l.materialCode ?? '-',
          description: l.description ?? '',
          size: l.sizeCode,
          qty: qty.toString(),
          uom: l.uom,
          unitPrice: Decimal.of(l.unitPrice).toFixed(4),
          amount: qty.mul(l.unitPrice).toFixed(2),
          exFactoryDate: l.exFactoryDate,
          conversions: l.qtyConversions ?? {},
        };
      }),
    });
    const data = Buffer.from(html, 'utf8');
    const name = `${po.po_no}${po.revision_no ? `-R${po.revision_no}` : ''}.html`;
    const up = await this.files.createUpload({
      originalName: name,
      mimeType: 'text/html',
      sizeBytes: data.length,
      retentionClass: 'invoice_8y',
    });
    const fileId = (up.file as { id: string }).id;
    await this.files.storage.put((up.file as { storageKey: string }).storageKey, data);
    await this.files.confirm(fileId);
    await this.files.attach({
      fileId,
      subjectType: PO_SUBJECT,
      subjectId: poId,
      purpose: 'other',
      caption: `PO document revision ${po.revision_no}`,
      sortOrder: po.revision_no,
    });
    await this.db.query(`UPDATE src.purchase_order SET document_file_id = $2 WHERE id = $1`, [poId, fileId]);
    return fileId;
  }

  private async reissueIfNeeded(poId: string) {
    const po = await this.row(poId);
    if (!po.document_file_id && !po.approved_at) return;
    await this.renderDocument(poId);
    if (po.issued_at) await this.emailDocument(poId);
  }

  private async emailDocument(poId: string): Promise<boolean> {
    const po = await this.row(poId);
    const email = await this.suppliers.primaryEmail(po.supplier_id);
    if (!email) return false;
    const le = await this.org.legalEntity(po.legal_entity_id);
    await this.messaging.send({
      templateCode: 'SRC_PO_ISSUED',
      channel: 'email',
      recipient: email,
      variables: {
        poNo: po.po_no,
        buyer: le.code,
        revision: po.revision_no,
        currency: po.currency,
        total: Decimal.of(po.total_amount).toFixed(2),
        exFactory: po.ex_factory_date ?? '-',
        documentName: `${po.po_no}${po.revision_no ? `-R${po.revision_no}` : ''}.html`,
      },
      relatedType: PO_SUBJECT,
      relatedId: poId,
    });
    return true;
  }

  /** `GET /{id}/pdf`: a short-lived download link to the latest PO document. */
  async document(id: string) {
    const po = await this.row(id);
    await this.access.assert('src.po.view', { legalEntityId: po.legal_entity_id });
    if (!po.document_file_id)
      throw AppError.rule('SRC_PO_NO_DOCUMENT', 'The PO document is produced when the PO is approved');
    return {
      fileId: po.document_file_id,
      revisionNo: po.revision_no,
      ...(await this.files.downloadUrl(po.document_file_id)),
    };
  }

  // ======================================================================================
  // reports (§4.4 (e))
  // ======================================================================================
  async reportOpenByWeek() {
    const p: unknown[] = [];
    const scope = scopeSql(await this.access.scopeFilter('src.report.view'), 'po.legal_entity_id', null, p);
    return toApiAll(
      await this.db.query(
        `SELECT to_char(date_trunc('week', coalesce(l.ex_factory_date, po.ex_factory_date)), 'YYYY-MM-DD') AS week_start,
           po.currency, count(DISTINCT po.id)::int AS po_count,
           sum(l.qty_ordered - l.qty_cancelled - l.qty_shipped) AS open_qty,
           sum(round((l.qty_ordered - l.qty_cancelled - l.qty_shipped) * l.unit_price, 4)) AS open_value
         FROM src.po_line l JOIN src.purchase_order po ON po.id = l.po_id
         WHERE po.status IN ('approved','issued','in_production','partially_shipped') AND l.qty_ordered - l.qty_cancelled - l.qty_shipped > 0
           AND ${scope}
         GROUP BY 1, 2 ORDER BY 1, 2`,
        p,
      ),
    );
  }

  /** Late POs (morning number, DQ 11.1): open quantity past ex-factory + grace. */
  async reportLate(asOf?: string) {
    const p: unknown[] = [asOf ?? todayIst()];
    const scope = scopeSql(await this.access.scopeFilter('src.report.view'), 'po.legal_entity_id', null, p);
    return toApiAll(
      await this.db.query(
        `SELECT po.id, po.po_no, po.status, po.ex_factory_date, po.grace_days, s.supplier_code, s.legal_name AS supplier_name,
           ($1::date - (po.ex_factory_date + po.grace_days)) AS days_late,
           (SELECT sum(qty_ordered - qty_cancelled - qty_shipped) FROM src.po_line l WHERE l.po_id = po.id) AS open_qty
         FROM src.purchase_order po JOIN src.supplier s ON s.id = po.supplier_id
         WHERE po.status IN ('approved','issued','in_production','partially_shipped')
           AND po.ex_factory_date + po.grace_days < $1::date AND ${scope}
         ORDER BY days_late DESC, po.po_no`,
        p,
      ),
    );
  }

  async reportPriceChanges(q: { from?: string; to?: string }) {
    const p: unknown[] = [q.from ?? null, q.to ?? null];
    const scope = scopeSql(await this.access.scopeFilter('src.report.view'), 'po.legal_entity_id', null, p);
    return toApiAll(
      await this.db.query(
        `SELECT r.*, po.po_no, po.currency, s.supplier_code, u.display_name AS changed_by_name, rc.code AS reason_code
         FROM src.po_revision r JOIN src.purchase_order po ON po.id = r.po_id JOIN src.supplier s ON s.id = po.supplier_id
         LEFT JOIN iam."user" u ON u.id = r.requested_by LEFT JOIN org.reason_code rc ON rc.id = r.reason_code_id
         WHERE r.change_type = 'price' AND ($1::date IS NULL OR r.created_at >= $1::date)
           AND ($2::date IS NULL OR r.created_at < $2::date + 1) AND ${scope}
         ORDER BY r.created_at DESC LIMIT 2000`,
        p,
      ),
    );
  }
}

function todayIst(): string {
  return new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
}

function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
