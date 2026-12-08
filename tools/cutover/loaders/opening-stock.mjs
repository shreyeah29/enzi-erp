// Opening stock per location and bin, with cost (spec §15 "open stock"). Loaded as INV stock adjustments with reason
// OPENING_STOCK (migration 0031): one adjustment per location (up to 1000 lines), each line valued at its unit cost.
// The adjustment goes to STOCK_ADJUSTMENT approval (HO Inventory Controller role) like any other; the designated
// cut-over approver approves it and the approval posts the stock movements (adjustment_gain). Stock for new stores
// normally arrives through an RPL opening allocation (§6.6); this file is for stock already on hand at cut-over.
import { q } from '../lib/api.mjs';
import { decimal, errs, oneOf, wholeNumber } from '../lib/checks.mjs';

export const OPENING_REASON = 'OPENING_STOCK';
const skuLabel = (d) => `${d.style_code}-${d.colour_code}-${d.size_code}`;

/** Lines already captured on OPENING_STOCK adjustments at a location (not rejected), keyed skuId|binId|status. */
export async function openingLines(ctx, locationId) {
  return ctx.cached(`opening:${locationId}`, async () => {
    const rc = await ctx.reasonCode('adjustment', OPENING_REASON);
    const map = new Map();
    if (!rc) return map;
    const list = await ctx.maker.get(`/admin/inv/adjustments${q({ locationId, limit: 500 })}`);
    for (const a of list.filter((x) => x.reasonCodeId === rc.id && x.status !== 'rejected')) {
      const full = await ctx.maker.get(`/admin/inv/adjustments/${a.id}`);
      for (const l of full.lines)
        map.set(`${l.skuId}|${l.binId ?? ''}|${l.stockStatus}`, {
          adjustmentId: a.id,
          adjustmentNo: a.adjustmentNo,
          status: a.status,
          approvalRequestId: a.approvalRequestId,
          qty: l.qtyDelta,
          unitCost: l.unitCost,
        });
    }
    return map;
  });
}

async function resolve(ctx, d) {
  const loc = await ctx.location(d.location_code);
  const bin = loc && d.bin_code ? (await ctx.bins(loc.id)).find((b) => b.code === d.bin_code) : null;
  const { sku } = await ctx.sku(d.style_code, d.colour_code, d.size_code);
  return { loc, bin, sku };
}

export default {
  entity: 'opening-stock',
  file: 'opening_stock.csv',
  headers: [
    'location_code',
    'bin_code',
    'style_code',
    'colour_code',
    'size_code',
    'stock_status',
    'qty',
    'unit_cost',
  ],
  required: ['location_code', 'style_code', 'colour_code', 'size_code', 'stock_status', 'qty', 'unit_cost'],
  key: (d) => `${d.location_code}|${d.bin_code}|${skuLabel(d)}|${d.stock_status}`,

  async validate(u, ctx) {
    if (u.records.length > 1)
      return [`${u.key} appears on more than one row (one row per location, bin, SKU, status)`];
    const d = u.records[0].data;
    const out = [
      oneOf(d.stock_status, 'stock_status', ['available', 'quarantine', 'damaged']),
      wholeNumber(d.qty, 'qty'),
      decimal(d.unit_cost, 'unit_cost'),
    ];
    const { loc, bin, sku } = await resolve(ctx, d);
    if (!loc) out.push(`location_code ${d.location_code} does not exist`);
    else {
      if (['in_transit', 'customs', 'supplier_site'].includes(loc.type))
        out.push(
          `location ${d.location_code} is a ${loc.type} location; opening stock goes to stores and warehouses`,
        );
      const le = (await ctx.cached('le', () => ctx.maker.get('/admin/legal-entities'))).find(
        (e) => e.id === loc.legalEntityId,
      );
      if (le && !le.holdsStock) out.push(`legal entity ${le.code} does not hold stock`);
      if (d.bin_code && !bin) out.push(`bin ${d.bin_code} does not exist at ${d.location_code}`);
      else if (bin && bin.status !== 'active') out.push(`bin ${d.bin_code} is ${bin.status}`);
    }
    if (!sku && !ctx.pendingSku(d.style_code, d.colour_code, d.size_code))
      out.push(`SKU ${skuLabel(d)} does not exist and is not in styles.csv`);
    if (!(await ctx.reasonCode('adjustment', OPENING_REASON)))
      out.push(`reason code ${OPENING_REASON} is missing (migration 0031)`);
    return errs(out);
  },

  async status(u, ctx) {
    const d = u.records[0].data;
    const { loc, bin, sku } = await resolve(ctx, d);
    if (!loc || !sku) return 'new';
    const hit = (await openingLines(ctx, loc.id)).get(`${sku.id}|${bin?.id ?? ''}|${d.stock_status}`);
    if (!hit) return 'new';
    return hit.status === 'posted' ? 'loaded' : 'partial';
  },

  async loadBatch(plan, ctx) {
    const results = new Map();
    const toApprove = new Map(); // approvalRequestId -> { adjustmentNo, keys }
    const byLoc = new Map();
    for (const { u } of plan) {
      const d = u.records[0].data;
      const { loc, bin, sku } = await resolve(ctx, d);
      if (!loc || !sku) {
        results.set(u.key, { error: `SKU ${skuLabel(d)} or location is not loaded` });
        continue;
      }
      const hit = (await openingLines(ctx, loc.id)).get(`${sku.id}|${bin?.id ?? ''}|${d.stock_status}`);
      if (hit) {
        const a = toApprove.get(hit.approvalRequestId) ?? { adjustmentNo: hit.adjustmentNo, keys: [] };
        a.keys.push(u.key);
        toApprove.set(hit.approvalRequestId, a);
        continue;
      }
      if (!byLoc.has(loc.id)) byLoc.set(loc.id, []);
      byLoc.get(loc.id).push({
        key: u.key,
        line: {
          skuId: sku.id,
          ...(bin ? { binId: bin.id } : {}),
          stockStatus: d.stock_status,
          qtyDelta: d.qty,
          unitCost: d.unit_cost,
          note: `cut-over row ${u.records[0].line}`,
        },
      });
    }
    for (const [locationId, rows] of byLoc) {
      for (let i = 0; i < rows.length; i += 1000) {
        const chunk = rows.slice(i, i + 1000);
        try {
          const adj = await ctx.maker.post('/admin/inv/adjustments', {
            locationId,
            reasonCode: OPENING_REASON,
            note: 'Opening stock loaded at cut-over (tools/cutover)',
            lines: chunk.map((r) => r.line),
          });
          toApprove.set(adj.approvalRequestId, {
            adjustmentNo: adj.adjustmentNo,
            keys: chunk.map((r) => r.key),
          });
        } catch (e) {
          for (const r of chunk) results.set(r.key, { error: e.message });
        }
      }
    }
    for (const [requestId, a] of toApprove) {
      try {
        const approval = await ctx.approve(requestId, `opening stock ${a.adjustmentNo}`);
        for (const k of a.keys) results.set(k, { adjustment: a.adjustmentNo, approval });
      } catch (e) {
        for (const k of a.keys) results.set(k, { error: `${a.adjustmentNo} approval: ${e.message}` });
      }
    }
    ctx.forget('opening:');
    return results;
  },
};
