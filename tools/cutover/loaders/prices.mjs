// Approved retail and member prices (spec §4.2 "Pricing", AC-05). Prices only take effect through a PRICE_CHANGE
// approval, and the loader keeps that path: it proposes price changes as the cut-over loader (maker,
// POST /admin/pim/price-changes) and the designated cut-over approver, who holds the FOUNDER role the PRICE_CHANGE
// policy names, approves each one (POST /admin/approvals/:id/decision). The engine refuses a decision by the requester,
// so maker-checker holds. One row = one price for a style colour (size_code blank) or a SKU override (size_code set).
// Rows are grouped into one price change per price list and valid_from date (up to 2000 lines each).
import { q } from '../lib/api.mjs';
import { date, decimal, errs, oneOf, toUnits } from '../lib/checks.mjs';

const LISTS = ['RETAIL_INR', 'MEMBER_INR'];
const istStart = (d) => Date.parse(`${d}T00:00:00+05:30`);
const itemCode = (d) => `${d.style_code}-${d.colour_code}${d.size_code ? `-${d.size_code}` : ''}`;

async function priceList(ctx, list) {
  return ctx.cached(`pl:${list}`, () => ctx.maker.get(`/admin/pim/reports/price-list/${list}`));
}

/** Pending price changes raised by the loader, with their lines (to resume after an interrupted run). */
async function pendingChanges(ctx) {
  return ctx.cached('pc:pending', async () => {
    const me = await ctx.maker.whoami();
    const list = await ctx.maker.get(`/admin/pim/price-changes${q({ status: 'pending_approval' })}`);
    const out = [];
    for (const pc of list.filter((p) => p.createdBy === me.id))
      out.push(await ctx.maker.get(`/admin/pim/price-changes/${pc.id}`));
    return out;
  });
}

async function target(ctx, d) {
  const { styleColour, sku } = await ctx.sku(d.style_code, d.colour_code, d.size_code || null);
  return d.size_code
    ? sku
      ? { skuId: sku.id }
      : null
    : styleColour
      ? { styleColourId: styleColour.id }
      : null;
}

async function inPending(ctx, d) {
  const t = await target(ctx, d);
  if (!t) return null;
  for (const pc of await pendingChanges(ctx)) {
    if (pc.priceListCode !== d.price_list || Date.parse(pc.validFrom) !== istStart(d.valid_from)) continue;
    const hit = pc.lines.find(
      (l) =>
        (t.skuId ? l.skuId === t.skuId : l.styleColourId === t.styleColourId) &&
        toUnits(l.price) === toUnits(d.price),
    );
    if (hit) return pc;
  }
  return null;
}

export default {
  entity: 'prices',
  file: 'prices.csv',
  headers: ['price_list', 'style_code', 'colour_code', 'size_code', 'price', 'mrp', 'valid_from'],
  required: ['price_list', 'style_code', 'colour_code', 'price', 'valid_from'],
  key: (d) => `${d.price_list}|${itemCode(d)}|${d.valid_from}`,

  async validate(u, ctx) {
    if (u.records.length > 1) return [`price ${u.key} appears on more than one row`];
    const d = u.records[0].data;
    const out = [
      oneOf(d.price_list, 'price_list', LISTS),
      decimal(d.price, 'price', { positive: true }),
      d.mrp ? decimal(d.mrp, 'mrp', { positive: true }) : null,
      d.mrp && Number(d.mrp) < Number(d.price) ? 'mrp is below price' : null,
      date(d.valid_from, 'valid_from'),
    ];
    const { styleColour, sku } = await ctx.sku(d.style_code, d.colour_code, d.size_code || null);
    const found = d.size_code ? sku : styleColour;
    if (!found && !ctx.pendingSku(d.style_code, d.colour_code, d.size_code || null))
      out.push(`${itemCode(d)} does not exist and is not in styles.csv`);
    return errs(out);
  },

  async status(u, ctx) {
    const d = u.records[0].data;
    const items = await priceList(ctx, d.price_list);
    const from = istStart(d.valid_from);
    const loaded = items.some(
      (i) =>
        i.itemCode === itemCode(d) &&
        (i.level === 'sku') === !!d.size_code &&
        toUnits(i.price) === toUnits(d.price) &&
        Date.parse(i.validFrom) >= from,
    );
    if (loaded) return 'loaded';
    return (await inPending(ctx, d)) ? 'partial' : 'new';
  },

  async loadBatch(plan, ctx) {
    const results = new Map();
    const toApprove = new Map(); // approvalRequestId -> { docNo, keys }
    const groups = new Map(); // list|validFrom -> units
    for (const { u } of plan) {
      const d = u.records[0].data;
      const pc = await inPending(ctx, d);
      if (pc) {
        const a = toApprove.get(pc.approvalRequestId) ?? { docNo: pc.docNo, keys: [] };
        a.keys.push(u.key);
        toApprove.set(pc.approvalRequestId, a);
        continue;
      }
      const g = `${d.price_list}|${d.valid_from}`;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(u);
    }
    for (const [g, units] of groups) {
      const [priceListCode, validFrom] = g.split('|');
      for (let i = 0; i < units.length; i += 2000) {
        const chunk = units.slice(i, i + 2000);
        try {
          const lines = [];
          for (const u of chunk) {
            const d = u.records[0].data;
            const t = await target(ctx, d);
            if (!t) throw new Error(`${itemCode(d)} is not loaded`);
            lines.push({ ...t, price: d.price, ...(d.mrp ? { mrp: d.mrp } : {}) });
          }
          const pc = await ctx.maker.post('/admin/pim/price-changes', {
            priceList: priceListCode,
            validFrom,
            reason: 'Cut-over: approved launch prices',
            lines,
          });
          toApprove.set(pc.approvalRequestId, { docNo: pc.docNo, keys: chunk.map((u) => u.key) });
        } catch (e) {
          for (const u of chunk) results.set(u.key, { error: e.message });
        }
      }
    }
    for (const [requestId, a] of toApprove) {
      try {
        const approval = await ctx.approve(requestId, `price change ${a.docNo}`);
        for (const k of a.keys) results.set(k, { priceChange: a.docNo, approval });
      } catch (e) {
        for (const k of a.keys) results.set(k, { error: `${a.docNo} approval: ${e.message}` });
      }
    }
    ctx.forget('pl:');
    ctx.forget('pc:');
    return results;
  },
};
