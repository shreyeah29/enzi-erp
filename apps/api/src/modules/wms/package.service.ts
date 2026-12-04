import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { RequestContext } from '../../platform/context/request-context.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApi, toApiAll, updateRow } from '../../platform/db/sql.js';
import { FilesService } from '../../platform/doc/files.service.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService, scopeSql } from '../../platform/iam/access.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import { StockService, TransferService } from '../inv/index.js';
import { FULFILMENT_SOURCE, type PickListRow, PickService, TRANSFER_SOURCE } from './pick.service.js';
import { THREE_PL_PORT, type ThreePlPort } from './three-pl.port.js';
import type * as S from './wms.schemas.js';

interface PackageRow {
  id: string;
  package_no: string;
  location_id: string;
  package_type: 'parcel' | 'carton';
  pick_list_id: string;
  fulfilment_id: string | null;
  transfer_order_id: string | null;
  weight_kg: string | null;
  dims_cm: string | null;
  courier_code: string | null;
  courier_awb: string | null;
  label_file_id: string | null;
  manifest_id: string | null;
  status: 'packed' | 'dispatched' | 'cancelled';
}
interface PackageLineRow {
  id: string;
  package_id: string;
  sku_id: string;
  source_line_id: string;
  qty: number;
}

const PACKAGE_SUBJECT = 'wms.package';
const MANIFEST_SUBJECT = 'wms.manifest';

const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/**
 * Packing and dispatch (spec §4.9): store-transfer cartons and online parcels, labels, dispatch and courier
 * manifests. Packed quantities can never exceed picked quantities. Dispatching a carton dispatches its transfer
 * through INV (stock → in transit) with the packed quantities; dispatching a parcel consumes the order lines'
 * reservations (`online_dispatch`). Emits `wms.package.dispatched`.
 */
@Injectable()
export class PackageService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FilesService) private readonly files: FilesService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(TransferService) private readonly transfers: TransferService,
    @Inject(PickService) private readonly picks: PickService,
    @Inject(THREE_PL_PORT) private readonly tpl: ThreePlPort,
  ) {}

  private async assertAt(perm: string, locationId: string) {
    const loc = await this.org.location(locationId);
    await this.access.assert(perm, { legalEntityId: loc.legalEntityId, locationId });
    return loc;
  }

  // =====================================================================================================
  // reads
  // =====================================================================================================
  async list(q: z.infer<typeof S.PackageListQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('wms.pick.view'), null, 'k.location_id', p)];
    if (q.locationId) where.push(`k.location_id = $${p.push(q.locationId)}`);
    if (q.status) where.push(`k.status = $${p.push(q.status)}`);
    if (q.transferOrderId) where.push(`k.transfer_order_id = $${p.push(q.transferOrderId)}`);
    if (q.fulfilmentId) where.push(`k.fulfilment_id = $${p.push(q.fulfilmentId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT k.*, (SELECT coalesce(sum(qty), 0)::int FROM wms.package_line l WHERE l.package_id = k.id) AS units
         FROM wms.package k WHERE ${where.join(' AND ')} ORDER BY k.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  async get(id: string) {
    const k = await this.db.one<PackageRow>(`SELECT * FROM wms.package WHERE id = $1`, [id]);
    if (!k) throw AppError.notFound('Package', id);
    await this.assertAt('wms.pick.view', k.location_id);
    const lines = await this.db.query<PackageLineRow>(
      `SELECT * FROM wms.package_line WHERE package_id = $1`,
      [id],
    );
    const codes = new Map(
      (await this.stock.skuInfo(lines.map((l) => l.sku_id))).map((s) => [s.id, s.skuCode]),
    );
    return {
      ...toApi(k),
      lines: lines.map((l) => ({ ...toApi<{ qty: number }>(l), skuCode: codes.get(l.sku_id) ?? null })),
    };
  }

  // =====================================================================================================
  // pack
  // =====================================================================================================
  async create(v: z.infer<typeof S.PackageIn>) {
    return this.db.tx(async () => {
      const pl = await lockRow<PickListRow>(this.db, 'wms.pick_list', v.pickListId, 'Pick list');
      await this.assertAt('wms.pack.execute', pl.location_id);
      if (pl.status !== 'in_progress' && pl.status !== 'completed')
        throw AppError.conflict('WMS_NOTHING_PICKED', `Pick list is ${pl.status}`);
      let sourceId: string;
      if (pl.purpose === 'transfer') {
        if (v.fulfilmentId)
          throw AppError.badRequest('WMS_PACKAGE_SOURCE', 'A transfer carton has no fulfilment');
        sourceId = pl.source_id!;
      } else {
        if (!v.fulfilmentId)
          throw AppError.badRequest('WMS_PACKAGE_SOURCE', 'A parcel needs its fulfilmentId');
        sourceId = v.fulfilmentId;
      }
      const picked = await this.picks.picked(pl.id, sourceId);
      if (!picked.length)
        throw AppError.rule('WMS_PACKAGE_SOURCE', 'The fulfilment is not on this pick list');
      // Room per source line = picked − already packed (non-cancelled packages).
      const packed = await this.db.query<{ source_line_id: string; qty: number }>(
        `SELECT l.source_line_id, sum(l.qty)::int AS qty FROM wms.package_line l JOIN wms.package k ON k.id = l.package_id
         WHERE k.pick_list_id = $1 AND k.status <> 'cancelled' GROUP BY l.source_line_id`,
        [pl.id],
      );
      const room = new Map(
        picked.map((p) => [
          p.source_line_id,
          {
            skuId: p.sku_id,
            left: p.picked - (packed.find((x) => x.source_line_id === p.source_line_id)?.qty ?? 0),
          },
        ]),
      );
      const alloc = new Map<string, { skuId: string; qty: number }>();
      for (const l of v.lines) {
        const skuId = l.skuId ?? (await this.stock.skuByBarcode(l.barcode!));
        let need = l.qty;
        for (const [lineId, r] of room) {
          if (need <= 0) break;
          if (r.skuId !== skuId || r.left <= 0) continue;
          const take = Math.min(need, r.left);
          r.left -= take;
          need -= take;
          const a = alloc.get(lineId) ?? { skuId, qty: 0 };
          a.qty += take;
          alloc.set(lineId, a);
        }
        if (need > 0)
          throw AppError.rule('WMS_PACK_EXCEEDS_PICKED', 'Cannot pack more than was picked', {
            skuId,
            short: need,
          });
      }
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('wms.package_seq')::text AS n`);
      const k = await insertRow<PackageRow>(this.db, 'wms.package', {
        packageNo: `PKG-${seq!.n.padStart(7, '0')}`,
        locationId: pl.location_id,
        packageType: pl.purpose === 'transfer' ? 'carton' : 'parcel',
        pickListId: pl.id,
        fulfilmentId: pl.purpose === 'online' ? sourceId : null,
        transferOrderId: pl.purpose === 'transfer' ? sourceId : null,
        weightKg: v.weightKg,
        dimsCm: v.dimsCm,
      });
      for (const [lineId, a] of alloc)
        await insertRow(
          this.db,
          'wms.package_line',
          { packageId: k.id, skuId: a.skuId, sourceLineId: lineId, qty: a.qty },
          { standard: false },
        );
      await this.audit.record({
        action: 'create',
        subjectType: PACKAGE_SUBJECT,
        subjectId: k.id,
        after: { ...k, lines: [...alloc.values()] },
      });
      return this.get(k.id);
    });
  }

  /** Cancel a packed (not dispatched) package: its units become packable again. */
  async cancel(id: string) {
    return this.db.tx(async () => {
      const k = await lockRow<PackageRow>(this.db, 'wms.package', id, 'Package');
      await this.assertAt('wms.pack.execute', k.location_id);
      if (k.status !== 'packed') throw AppError.conflict('WMS_PACKAGE_STATE', `Package is ${k.status}`);
      await updateRow(this.db, 'wms.package', id, { status: 'cancelled' });
      await this.audit.record({
        action: 'state_change',
        subjectType: PACKAGE_SUBJECT,
        subjectId: id,
        before: { status: 'packed' },
        after: { status: 'cancelled' },
      });
      return this.get(id);
    });
  }

  /**
   * Label (spec §4.9 (b)): a carton label for transfers, or the parcel label carrying the courier AWB (booked by OMS
   * through its courier port, [ASM] passed in here until OMS exists). Rendered as HTML and stored through FilesService.
   */
  async label(id: string, v: z.infer<typeof S.LabelIn>) {
    return this.db.tx(async () => {
      const k = await lockRow<PackageRow>(this.db, 'wms.package', id, 'Package');
      await this.assertAt('wms.pack.execute', k.location_id);
      if (k.status === 'cancelled') throw AppError.conflict('WMS_PACKAGE_STATE', 'Package is cancelled');
      if (k.package_type === 'carton' && v.courierAwb)
        throw AppError.badRequest('WMS_CARTON_AWB', 'Transfer cartons carry no courier AWB');
      if (v.courierAwb && v.courierAwb !== k.courier_awb) {
        const dup = await this.db.one(`SELECT 1 FROM wms.package WHERE courier_awb = $1 AND id <> $2`, [
          v.courierAwb,
          id,
        ]);
        if (dup)
          throw AppError.conflict('WMS_AWB_EXISTS', `AWB ${v.courierAwb} is already on another package`);
      }
      const courierCode = v.courierCode ?? k.courier_code;
      const awb = v.courierAwb ?? k.courier_awb;
      const full = await this.get(id);
      const loc = await this.org.location(k.location_id);
      let dest = '';
      if (k.transfer_order_id) {
        const t = (await this.transfers.get(k.transfer_order_id)) as unknown as {
          transferNo: string;
          toLocationId: string;
        };
        dest = `Transfer ${t.transferNo} → ${(await this.org.location(t.toLocationId)).code}`;
      } else dest = `Fulfilment ${k.fulfilment_id}`;
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(k.package_no)}</title></head><body>
<h1>${esc(k.package_no)}</h1>
<p>${k.package_type === 'carton' ? 'Carton' : 'Parcel'} from ${esc(loc.code)} — ${esc(dest)}</p>
${awb ? `<p>Courier ${esc(courierCode)} AWB <strong>${esc(awb)}</strong></p>` : ''}
${k.weight_kg ? `<p>Weight ${esc(k.weight_kg)} kg${k.dims_cm ? `, ${esc(k.dims_cm)} cm` : ''}</p>` : ''}
<table><tr><th>SKU</th><th>Qty</th></tr>${full.lines.map((l) => `<tr><td>${esc(l.skuCode)}</td><td>${esc(l.qty)}</td></tr>`).join('')}</table>
</body></html>`;
      const fileId = await this.storeHtml(
        `${k.package_no}-label.html`,
        html,
        PACKAGE_SUBJECT,
        id,
        'Package label',
      );
      await updateRow(this.db, 'wms.package', id, { courierCode, courierAwb: awb, labelFileId: fileId });
      await this.audit.record({
        action: 'update',
        subjectType: PACKAGE_SUBJECT,
        subjectId: id,
        after: { courierCode, courierAwb: awb, labelFileId: fileId },
      });
      return { ...(await this.get(id)), labelUrl: (await this.files.downloadUrl(fileId)) as unknown };
    });
  }

  private async storeHtml(
    name: string,
    html: string,
    subjectType: string,
    subjectId: string,
    caption: string,
  ) {
    const data = Buffer.from(html, 'utf8');
    const up = await this.files.createUpload({
      originalName: name,
      mimeType: 'text/html',
      sizeBytes: data.length,
      retentionClass: 'general',
    });
    const file = up.file as { id: string; storageKey: string };
    await this.files.storage.put(file.storageKey, data);
    await this.files.confirm(file.id);
    await this.files.attach({
      fileId: file.id,
      subjectType,
      subjectId,
      purpose: 'other',
      caption,
      sortOrder: 0,
    });
    return file.id;
  }

  // =====================================================================================================
  // dispatch
  // =====================================================================================================
  /**
   * Dispatch a package together with every other packed package of the same transfer / fulfilment.
   * Transfers may not leave with unpicked lines; online fulfilments may ship partially (§4.9 (c), DQ 7.7).
   */
  async dispatch(id: string) {
    return this.db.tx(async () => {
      const k = await lockRow<PackageRow>(this.db, 'wms.package', id, 'Package');
      const loc = await this.assertAt('wms.dispatch', k.location_id);
      if (k.status !== 'packed') throw AppError.conflict('WMS_PACKAGE_STATE', `Package is ${k.status}`);
      const group = await this.db.query<PackageRow>(
        `SELECT * FROM wms.package WHERE status = 'packed' AND ${k.transfer_order_id ? 'transfer_order_id' : 'fulfilment_id'} = $1
         ORDER BY package_no FOR UPDATE`,
        [k.transfer_order_id ?? k.fulfilment_id],
      );
      const lines = await this.db.query<PackageLineRow>(
        `SELECT * FROM wms.package_line WHERE package_id = ANY($1::uuid[])`,
        [group.map((g) => g.id)],
      );
      const bySourceLine = new Map<string, number>();
      for (const l of lines)
        bySourceLine.set(l.source_line_id, (bySourceLine.get(l.source_line_id) ?? 0) + l.qty);

      if (k.transfer_order_id) {
        if ((await this.picks.unpicked(TRANSFER_SOURCE, k.transfer_order_id)) > 0)
          throw AppError.rule(
            'WMS_UNPICKED_LINES',
            'The transfer still has unpicked lines; complete the pick list first',
          );
        const t = (await this.transfers.get(k.transfer_order_id)) as unknown as {
          lines: { id: string; skuId: string }[];
        };
        await this.transfers.dispatch(k.transfer_order_id, {
          lines: t.lines.map((l) => ({ skuId: l.skuId, qty: bySourceLine.get(l.id) ?? 0 })),
        });
      } else {
        for (const g of group)
          if (!g.courier_awb)
            throw AppError.rule(
              'WMS_AWB_REQUIRED',
              `Parcel ${g.package_no} has no courier AWB; print its label first`,
            );
        const tasks = await this.picks.picked(k.pick_list_id, k.fulfilment_id!);
        for (const [lineId, qty] of bySourceLine) {
          const task = tasks.find((t) => t.source_line_id === lineId)!;
          await this.stock.consume(task.reservation_id, {
            movementType: 'online_dispatch',
            sourceType: FULFILMENT_SOURCE,
            sourceId: k.fulfilment_id!,
            sourceLineId: lineId,
            qty,
          });
        }
      }

      const me = RequestContext.userId();
      for (const g of group) {
        await updateRow(this.db, 'wms.package', g.id, {
          status: 'dispatched',
          dispatchedBy: me,
          dispatchedAt: new Date(),
        });
        await this.audit.record({
          action: 'state_change',
          subjectType: PACKAGE_SUBJECT,
          subjectId: g.id,
          before: { status: 'packed' },
          after: { status: 'dispatched' },
        });
        await this.outbox.publish('wms.package.dispatched', PACKAGE_SUBJECT, g.id, {
          packageNo: g.package_no,
          packageType: g.package_type,
          locationId: loc.id,
          transferOrderId: g.transfer_order_id,
          fulfilmentId: g.fulfilment_id,
          courierCode: g.courier_code,
          courierAwb: g.courier_awb,
          lines: lines
            .filter((l) => l.package_id === g.id)
            .map((l) => ({ skuId: l.sku_id, sourceLineId: l.source_line_id, qty: l.qty })),
        });
      }
      await this.tpl.notifyDispatch({
        packageIds: group.map((g) => g.id),
        sourceType: k.transfer_order_id ? TRANSFER_SOURCE : FULFILMENT_SOURCE,
        sourceId: (k.transfer_order_id ?? k.fulfilment_id)!,
      });
      return { dispatched: await Promise.all(group.map((g) => this.get(g.id))) };
    });
  }

  // =====================================================================================================
  // courier manifests
  // =====================================================================================================
  async manifests(q: z.infer<typeof S.ManifestQuery>) {
    const p: unknown[] = [];
    const where = [scopeSql(await this.access.scopeFilter('wms.pick.view'), null, 'm.location_id', p)];
    if (q.locationId) where.push(`m.location_id = $${p.push(q.locationId)}`);
    p.push(q.limit);
    return toApiAll(
      await this.db.query(
        `SELECT m.* FROM wms.manifest m WHERE ${where.join(' AND ')} ORDER BY m.created_at DESC LIMIT $${p.length}`,
        p,
      ),
    );
  }

  async manifest(id: string) {
    const m = await this.db.one<{ id: string; location_id: string }>(
      `SELECT * FROM wms.manifest WHERE id = $1`,
      [id],
    );
    if (!m) throw AppError.notFound('Manifest', id);
    await this.assertAt('wms.pick.view', m.location_id);
    const pkgs = await this.db.query(`SELECT * FROM wms.package WHERE manifest_id = $1 ORDER BY package_no`, [
      id,
    ]);
    return { ...toApi(m), packages: toApiAll(pkgs) };
  }

  /**
   * Courier handover manifest (§4.9 (b)): the parcels handed to one courier. Packed parcels on it are dispatched now;
   * already-dispatched parcels not yet on a manifest may be added.
   */
  async createManifest(v: z.infer<typeof S.ManifestIn>) {
    return this.db.tx(async () => {
      const loc = await this.assertAt('wms.dispatch', v.locationId);
      const pkgs = await this.db.query<PackageRow>(
        `SELECT * FROM wms.package WHERE id = ANY($1::uuid[]) ORDER BY package_no FOR UPDATE`,
        [v.packageIds],
      );
      if (pkgs.length !== new Set(v.packageIds).size) throw AppError.notFound('Package');
      for (const k of pkgs) {
        if (k.location_id !== loc.id || k.package_type !== 'parcel')
          throw AppError.rule('WMS_MANIFEST_PACKAGE', `${k.package_no} is not a parcel of this warehouse`);
        if (k.manifest_id)
          throw AppError.conflict('WMS_MANIFEST_PACKAGE', `${k.package_no} is already on a manifest`);
        if (k.status === 'cancelled')
          throw AppError.conflict('WMS_PACKAGE_STATE', `${k.package_no} is cancelled`);
        if (k.courier_code && k.courier_code !== v.courierCode)
          throw AppError.rule('WMS_MANIFEST_COURIER', `${k.package_no} is booked with ${k.courier_code}`);
      }
      for (const k of pkgs) {
        const cur = await this.db.one<{ status: string }>(`SELECT status FROM wms.package WHERE id = $1`, [
          k.id,
        ]);
        if (cur!.status === 'packed') await this.dispatch(k.id);
      }
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('wms.manifest_seq')::text AS n`);
      const m = await insertRow<{ id: string; manifest_no: string }>(this.db, 'wms.manifest', {
        manifestNo: `MAN-${seq!.n.padStart(6, '0')}`,
        locationId: loc.id,
        courierCode: v.courierCode,
        packageCount: pkgs.length,
        handedOverBy: RequestContext.userId(),
        handedOverAt: new Date(),
      });
      await this.db.query(
        `UPDATE wms.package SET manifest_id = $2, courier_code = coalesce(courier_code, $3), updated_at = now() WHERE id = ANY($1::uuid[])`,
        [v.packageIds, m.id, v.courierCode],
      );
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(m.manifest_no)}</title></head><body>
<h1>Courier manifest ${esc(m.manifest_no)}</h1><p>${esc(loc.code)} → ${esc(v.courierCode)}, ${pkgs.length} parcel(s), ${new Date().toISOString()}</p>
<table><tr><th>Package</th><th>AWB</th><th>Weight kg</th></tr>${pkgs
        .map(
          (k) =>
            `<tr><td>${esc(k.package_no)}</td><td>${esc(k.courier_awb)}</td><td>${esc(k.weight_kg)}</td></tr>`,
        )
        .join('')}</table><p>Received by courier: ____________________</p></body></html>`;
      const fileId = await this.storeHtml(
        `${m.manifest_no}.html`,
        html,
        MANIFEST_SUBJECT,
        m.id,
        'Courier manifest',
      );
      await updateRow(this.db, 'wms.manifest', m.id, { fileId });
      await this.audit.record({
        action: 'create',
        subjectType: MANIFEST_SUBJECT,
        subjectId: m.id,
        after: { ...m, packageIds: v.packageIds },
      });
      return this.manifest(m.id);
    });
  }
}
