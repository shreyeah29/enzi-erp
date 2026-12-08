// Colour master (spec §5.5). POST /admin/pim/colours; existing codes are skipped.
import { errs } from '../lib/checks.mjs';

export default {
  entity: 'colours',
  file: 'colours.csv',
  headers: ['colour_code', 'colour_name', 'colour_family', 'hex'],
  required: ['colour_code', 'colour_name'],
  key: (d) => d.colour_code,

  async validate(u) {
    if (u.records.length > 1) return [`colour ${u.key} appears on more than one row`];
    const d = u.records[0].data;
    return errs(
      /^[A-Z0-9]{2,10}$/.test(d.colour_code)
        ? null
        : 'colour_code must be 2 to 10 upper-case letters or digits',
      d.colour_name.length > 60 ? 'colour_name is longer than 60' : null,
      d.colour_family.length > 30 ? 'colour_family is longer than 30' : null,
      d.hex && !/^#[0-9A-Fa-f]{6}$/.test(d.hex) ? `hex "${d.hex}" must look like #1A2B3C` : null,
    );
  },

  async status(u, ctx) {
    return (await ctx.colour(u.key)) ? 'loaded' : 'new';
  },

  register(u, ctx) {
    ctx.pending.colour.add(u.key);
  },

  async load(u, ctx) {
    const d = u.records[0].data;
    const row = await ctx.maker.post('/admin/pim/colours', {
      code: d.colour_code,
      name: d.colour_name,
      ...(d.colour_family ? { colourFamily: d.colour_family } : {}),
      ...(d.hex ? { hex: d.hex } : {}),
    });
    ctx.forget('colours');
    return { colourId: row.id };
  },
};
