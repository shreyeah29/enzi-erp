// Styles and colourways (spec §5.5, AC-04). One row per style colour; the style columns repeat on each row.
// POST /admin/pim/styles creates the style (draft); POST /admin/pim/styles/:id/colours adds each colourway, which
// generates one SKU per size of the style's scale, each with a primary ENZI EAN-13 barcode. Supplier barcodes, if any,
// come from barcodes.csv. Styles stay in draft: activation needs images, prices and bulk approval (§5.5.3) and is done
// in the Back Office after cut-over.
import { code, decimal, errs, oneOf, sameAcross } from '../lib/checks.mjs';

const STYLE_COLS = [
  'style_name',
  'category_code',
  'gender',
  'season_code',
  'collection_code',
  'size_scale_code',
  'hsn_code',
  'description',
];

async function isLeaf(ctx, cat) {
  const all = await ctx.cached('categories', () => ctx.maker.get('/admin/pim/categories'));
  return !all.some((c) => c.parentId === cat.id);
}

export default {
  entity: 'styles',
  file: 'styles.csv',
  headers: ['style_code', ...STYLE_COLS, 'colour_code', 'unit_weight_kg'],
  required: [
    'style_code',
    'style_name',
    'category_code',
    'gender',
    'season_code',
    'size_scale_code',
    'colour_code',
  ],
  key: (d) => d.style_code,

  async validate(u, ctx) {
    const d = u.records[0].data;
    const out = [code(d.style_code, 'style_code', 20), ...sameAcross(u, STYLE_COLS)];
    out.push(
      d.style_name.length > 120 ? 'style_name is longer than 120' : null,
      d.description.length > 4000 ? 'description is longer than 4000' : null,
      oneOf(d.gender, 'gender', ['men', 'women', 'unisex', 'na']),
    );
    const cat = await ctx.category(d.category_code);
    if (!cat)
      out.push(
        `category_code ${d.category_code} does not exist (set up categories in the Back Office first)`,
      );
    else if (!(await isLeaf(ctx, cat))) out.push(`category ${d.category_code} is not a leaf category`);
    const season = await ctx.season(d.season_code);
    if (!season) out.push(`season_code ${d.season_code} does not exist`);
    else if (d.collection_code && !(await ctx.collection(season.id, d.collection_code)))
      out.push(`collection_code ${d.collection_code} does not exist in season ${d.season_code}`);
    if (!(await ctx.scale(d.size_scale_code)) && !ctx.pending.scale.has(d.size_scale_code))
      out.push(`size_scale_code ${d.size_scale_code} does not exist and is not in size_scales.csv`);
    if (d.hsn_code && !(await ctx.hsn(d.hsn_code)) && !ctx.pending.hsn.has(d.hsn_code))
      out.push(`hsn_code ${d.hsn_code} does not exist and is not in hsn.csv`);
    const seen = new Set();
    for (const r of u.records) {
      const c = r.data.colour_code;
      if (seen.has(c)) out.push(`line ${r.line}: colour ${c} appears twice for style ${u.key}`);
      seen.add(c);
      if (!(await ctx.colour(c)) && !ctx.pending.colour.has(c))
        out.push(`line ${r.line}: colour_code ${c} does not exist and is not in colours.csv`);
      if (r.data.unit_weight_kg) {
        const e = decimal(r.data.unit_weight_kg, 'unit_weight_kg', { positive: true, maxDp: 3 });
        if (e) out.push(`line ${r.line}: ${e}`);
      }
    }
    const existing = await ctx.style(d.style_code);
    if (existing) {
      if (existing.sizeScaleCode !== d.size_scale_code)
        out.push(`style ${u.key} exists with size scale ${existing.sizeScaleCode}, not ${d.size_scale_code}`);
      if (existing.status === 'discontinued') out.push(`style ${u.key} exists and is discontinued`);
    }
    return errs(out);
  },

  async status(u, ctx) {
    const s = await ctx.style(u.key);
    if (!s) return 'new';
    const have = new Set(s.colours.map((c) => c.colourCode));
    return u.records.every((r) => have.has(r.data.colour_code)) ? 'loaded' : 'partial';
  },

  register(u, ctx) {
    ctx.pending.style.set(u.key, {
      scale: u.records[0].data.size_scale_code,
      colours: new Set(u.records.map((r) => r.data.colour_code)),
    });
  },

  async load(u, ctx) {
    const d = u.records[0].data;
    let style = await ctx.style(d.style_code);
    if (!style) {
      const season = await ctx.season(d.season_code);
      const coll = d.collection_code ? await ctx.collection(season.id, d.collection_code) : null;
      const hsn = d.hsn_code ? await ctx.hsn(d.hsn_code) : null;
      if (d.hsn_code && !hsn) throw new Error(`HSN ${d.hsn_code} is not loaded`);
      const scale = await ctx.scale(d.size_scale_code);
      if (!scale) throw new Error(`size scale ${d.size_scale_code} is not loaded`);
      await ctx.maker.post('/admin/pim/styles', {
        styleCode: d.style_code,
        name: d.style_name,
        categoryId: (await ctx.category(d.category_code)).id,
        gender: d.gender,
        seasonId: season.id,
        ...(coll ? { collectionId: coll.id } : {}),
        sizeScaleId: scale.id,
        ...(hsn ? { hsnCodeId: hsn.id } : {}),
        ...(d.description ? { description: d.description } : {}),
      });
      ctx.forget(`style:${d.style_code}`);
      style = await ctx.style(d.style_code);
    }
    const have = new Set(style.colours.map((c) => c.colourCode));
    let colours = 0;
    let skus = 0;
    for (const r of u.records) {
      if (have.has(r.data.colour_code)) continue;
      const colour = await ctx.colour(r.data.colour_code);
      if (!colour) throw new Error(`colour ${r.data.colour_code} is not loaded`);
      const sc = await ctx.maker.post(`/admin/pim/styles/${style.id}/colours`, {
        colourId: colour.id,
        ...(r.data.unit_weight_kg ? { unitWeightKg: r.data.unit_weight_kg } : {}),
      });
      colours++;
      skus += sc.skus?.length ?? 0;
    }
    ctx.forget(`style:${d.style_code}`);
    return { styleId: style.id, coloursAdded: colours, skusGenerated: skus };
  },
};
