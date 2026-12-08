// HSN codes and their GST rate rules (spec §5.19). Migrations seed no HSN codes, so they are loaded here.
// Codes: POST /admin/tax/hsn-codes. Rules: POST /admin/tax/rate-rules, which raises TAX_CONFIG_CHANGE; the
// designated approver (External Reviewer role) approves it. One row = one HSN code with one rule.
import { q } from '../lib/api.mjs';
import { date, decimal, errs } from '../lib/checks.mjs';

const ruleMatches = (r, d) => r.effectiveFrom?.slice(0, 10) === d.effective_from;

async function rules(ctx, hsnId) {
  return ctx.maker.get(`/admin/tax/rate-rules${q({ hsnCodeId: hsnId })}`);
}

export default {
  entity: 'hsn',
  file: 'hsn.csv',
  headers: [
    'hsn_code',
    'description',
    'effective_from',
    'rate_below_pct',
    'unit_value_threshold',
    'rate_at_or_above_pct',
    'cess_pct',
  ],
  required: ['hsn_code', 'description', 'effective_from', 'rate_below_pct'],
  key: (d) => d.hsn_code,

  async validate(u) {
    if (u.records.length > 1) return [`HSN ${u.key} appears on more than one row`];
    const d = u.records[0].data;
    return errs(
      /^[0-9]{4,8}$/.test(d.hsn_code) ? null : `hsn_code "${d.hsn_code}" must be 4 to 8 digits`,
      d.description.length > 300 ? 'description is longer than 300' : null,
      date(d.effective_from, 'effective_from'),
      decimal(d.rate_below_pct, 'rate_below_pct'),
      d.unit_value_threshold
        ? decimal(d.unit_value_threshold, 'unit_value_threshold', { positive: true })
        : null,
      d.rate_at_or_above_pct ? decimal(d.rate_at_or_above_pct, 'rate_at_or_above_pct') : null,
      d.cess_pct ? decimal(d.cess_pct, 'cess_pct') : null,
      !d.unit_value_threshold !== !d.rate_at_or_above_pct
        ? 'unit_value_threshold and rate_at_or_above_pct go together'
        : null,
    );
  },

  async status(u, ctx) {
    const d = u.records[0].data;
    const h = await ctx.hsn(d.hsn_code);
    if (!h) return 'new';
    const rs = await rules(ctx, h.id);
    const r = rs.find((x) => ruleMatches(x, d) && x.status !== 'rejected');
    return r?.status === 'approved' ? 'loaded' : 'partial';
  },

  register(u, ctx) {
    ctx.pending.hsn.add(u.key);
  },

  async load(u, ctx) {
    const d = u.records[0].data;
    let h = await ctx.hsn(d.hsn_code);
    if (!h) {
      h = await ctx.maker.post('/admin/tax/hsn-codes', { code: d.hsn_code, description: d.description });
      ctx.forget('hsn');
    }
    let rule = (await rules(ctx, h.id)).find((x) => ruleMatches(x, d) && x.status !== 'rejected');
    if (!rule) {
      rule = await ctx.maker.post('/admin/tax/rate-rules', {
        hsnCodeId: h.id,
        effectiveFrom: d.effective_from,
        rateBelowPct: d.rate_below_pct,
        ...(d.unit_value_threshold
          ? { unitValueThreshold: d.unit_value_threshold, rateAtOrAbovePct: d.rate_at_or_above_pct }
          : {}),
        cessPct: d.cess_pct || '0',
      });
    }
    const approval =
      rule.status === 'approved'
        ? 'approved'
        : await ctx.approve(rule.approvalRequestId, `GST rate rule for HSN ${d.hsn_code}`);
    return { hsnCodeId: h.id, ruleId: rule.id, approval };
  },
};
