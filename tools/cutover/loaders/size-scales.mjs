// Size scales (spec §5.5): one row per size, in the order the sizes sort. POST /admin/pim/size-scales.
// An existing scale is never changed by the loader: if its sizes differ from the file, the rows are reported.
import { code, errs } from '../lib/checks.mjs';

export default {
  entity: 'size-scales',
  file: 'size_scales.csv',
  headers: ['scale_code', 'scale_name', 'size_code', 'size_label'],
  required: ['scale_code', 'scale_name', 'size_code', 'size_label'],
  key: (d) => d.scale_code,

  async validate(u, ctx) {
    const out = [code(u.key, 'scale_code', 20)];
    const seen = new Set();
    for (const r of u.records) {
      const d = r.data;
      if (!/^[A-Z0-9]{1,10}$/.test(d.size_code))
        out.push(`line ${r.line}: size_code "${d.size_code}" must be 1 to 10 upper-case letters or digits`);
      if (d.size_label.length > 20) out.push(`line ${r.line}: size_label is longer than 20`);
      if (seen.has(d.size_code)) out.push(`line ${r.line}: size ${d.size_code} appears twice in the scale`);
      seen.add(d.size_code);
      if (d.scale_name !== u.records[0].data.scale_name)
        out.push(`line ${r.line}: scale_name differs from line ${u.records[0].line}`);
    }
    if (u.records.length > 40) out.push('a scale has at most 40 sizes');
    const existing = await ctx.scale(u.key);
    if (existing) {
      const want = u.records.map((r) => r.data.size_code).join(',');
      const have = existing.sizes.map((s) => s.code).join(',');
      if (want !== have)
        out.push(
          `scale ${u.key} exists with sizes ${have}; the file has ${want} (the loader does not change scales)`,
        );
    }
    return errs(out);
  },

  async status(u, ctx) {
    return (await ctx.scale(u.key)) ? 'loaded' : 'new';
  },

  register(u, ctx) {
    ctx.pending.scale.set(
      u.key,
      u.records.map((r) => r.data.size_code),
    );
  },

  async load(u, ctx) {
    const row = await ctx.maker.post('/admin/pim/size-scales', {
      code: u.key,
      name: u.records[0].data.scale_name,
      sizes: u.records.map((r) => ({ code: r.data.size_code, label: r.data.size_label })),
    });
    ctx.forget('scales');
    return { sizeScaleId: row.id, sizes: u.records.length };
  },
};
