// Additional barcodes already printed on goods (for example a supplier's EAN-13), added to SKUs that the styles
// loader generated. Every SKU already has an ENZI EAN-13; this file is optional. POST /admin/pim/skus/:id/barcodes.
// The natural key is the barcode value: GET /admin/pim/barcodes/:value finds it if it is loaded.
import { errs, oneOf } from '../lib/checks.mjs';

function ean13Ok(v) {
  if (!/^\d{13}$/.test(v)) return false;
  const sum = [...v.slice(0, 12)].reduce((s, c, i) => s + Number(c) * (i % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === Number(v[12]);
}

export default {
  entity: 'barcodes',
  file: 'barcodes.csv',
  headers: ['style_code', 'colour_code', 'size_code', 'barcode', 'symbology', 'is_primary'],
  required: ['style_code', 'colour_code', 'size_code', 'barcode', 'symbology'],
  key: (d) => d.barcode,

  async validate(u, ctx) {
    if (u.records.length > 1) return [`barcode ${u.key} appears on more than one row`];
    const d = u.records[0].data;
    const out = [
      oneOf(d.symbology, 'symbology', ['EAN13', 'CODE128']),
      d.is_primary ? oneOf(d.is_primary, 'is_primary', ['true', 'false']) : null,
      d.barcode.length < 4 || d.barcode.length > 50 ? 'barcode must be 4 to 50 characters' : null,
      d.symbology === 'EAN13' && !ean13Ok(d.barcode) ? 'EAN-13 check digit is wrong' : null,
    ];
    const { sku } = await ctx.sku(d.style_code, d.colour_code, d.size_code);
    if (!sku && !ctx.pendingSku(d.style_code, d.colour_code, d.size_code))
      out.push(`SKU ${d.style_code}-${d.colour_code}-${d.size_code} does not exist and is not in styles.csv`);
    const existing = await ctx.maker.find(`/admin/pim/barcodes/${encodeURIComponent(d.barcode)}`);
    if (existing && sku && existing.id !== sku.id)
      out.push(`barcode ${d.barcode} already belongs to SKU ${existing.skuCode}`);
    return errs(out);
  },

  async status(u, ctx) {
    return (await ctx.maker.find(`/admin/pim/barcodes/${encodeURIComponent(u.key)}`)) ? 'loaded' : 'new';
  },

  async load(u, ctx) {
    const d = u.records[0].data;
    const { sku } = await ctx.sku(d.style_code, d.colour_code, d.size_code);
    if (!sku) throw new Error(`SKU ${d.style_code}-${d.colour_code}-${d.size_code} is not loaded`);
    const row = await ctx.maker.post(`/admin/pim/skus/${sku.id}/barcodes`, {
      value: d.barcode,
      symbology: d.symbology,
      isPrimary: d.is_primary === 'true',
      source: 'supplier',
    });
    ctx.forget(`style:${d.style_code}`);
    return { barcodeId: row.id, skuId: sku.id };
  },
};
