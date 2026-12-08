// In-flight purchase orders: POs placed with suppliers before go-live (spec §4.4 "In-flight PO capture", OD-46,
// M2). POST /admin/src/purchase-orders/legacy-capture enters each PO once, flagged `legacy_capture`, keeping the
// supplier's PO number, in status approved / issued / in_production. By design (ASM OD-46 in po.service.ts) this skips
// PO_APPROVAL and the bulk-approval gate: the PO was already approved and placed outside ENZI ERP. The checker step is
// the reconciliation report (open quantity and value per PO), signed off by the Founder and Sourcing Manager.
// One row = one SKU line; rows with the same legacy_po_no form one PO and must agree on the header columns.
// Finished-goods POs only; material POs are entered in the Back Office.
import { code, date, decimal, errs, oneOf, sameAcross, wholeNumber } from '../lib/checks.mjs';

const HEADER = [
  'legal_entity_code',
  'supplier_code',
  'po_type',
  'ship_to_location_code',
  'currency',
  'incoterm',
  'payment_term_code',
  'po_date',
  'ex_factory_date',
  'status',
];
const DEFAULT_ENTITY = 'ENZ-SG'; // buyer entity default [OWN DQ 1.2, 1.9]

export default {
  entity: 'in-flight-pos',
  file: 'in_flight_pos.csv',
  headers: ['legacy_po_no', ...HEADER, 'style_code', 'colour_code', 'size_code', 'qty', 'unit_price'],
  required: [
    'legacy_po_no',
    'supplier_code',
    'po_type',
    'ship_to_location_code',
    'ex_factory_date',
    'status',
    'style_code',
    'colour_code',
    'size_code',
    'qty',
    'unit_price',
  ],
  key: (d) => d.legacy_po_no,

  async validate(u, ctx) {
    const d = u.records[0].data;
    const out = [
      code(d.legacy_po_no, 'legacy_po_no', 30),
      /^[A-Z0-9][A-Z0-9-]*$/.test(d.legacy_po_no) ? null : 'legacy_po_no may hold only A-Z, 0-9 and -',
      ...sameAcross(u, HEADER),
      oneOf(d.po_type, 'po_type', ['finished_goods']),
      oneOf(d.status, 'status', ['approved', 'issued', 'in_production']),
      date(d.ex_factory_date, 'ex_factory_date'),
      d.po_date ? date(d.po_date, 'po_date') : null,
      d.currency && !/^[A-Z]{3}$/.test(d.currency) ? 'currency must be 3 upper-case letters' : null,
    ];
    const le = await ctx.legalEntity(d.legal_entity_code || DEFAULT_ENTITY);
    if (!le) out.push(`legal entity ${d.legal_entity_code || DEFAULT_ENTITY} does not exist`);
    const sup = await ctx.supplier(d.supplier_code);
    if (!sup && !ctx.pending.supplier.has(d.supplier_code))
      out.push(`supplier ${d.supplier_code} does not exist and is not in suppliers.csv`);
    if (sup && ['blocked', 'inactive'].includes(sup.status))
      out.push(`supplier ${d.supplier_code} is ${sup.status}`);
    const loc = await ctx.location(d.ship_to_location_code);
    if (!loc) out.push(`ship_to_location_code ${d.ship_to_location_code} does not exist`);
    else if (loc.type !== 'warehouse') out.push('finished-goods POs ship to a warehouse');
    if (d.payment_term_code && !(await ctx.paymentTerm(d.payment_term_code)))
      out.push(`payment_term_code ${d.payment_term_code} does not exist`);
    const skus = new Set();
    const prices = new Map();
    for (const r of u.records) {
      const x = r.data;
      const e = [wholeNumber(x.qty, 'qty'), decimal(x.unit_price, 'unit_price')].filter(Boolean);
      for (const m of e) out.push(`line ${r.line}: ${m}`);
      const k = `${x.style_code}|${x.colour_code}|${x.size_code}`;
      if (skus.has(k)) out.push(`line ${r.line}: the SKU appears twice on PO ${u.key}`);
      skus.add(k);
      const sc = `${x.style_code}|${x.colour_code}`;
      if (prices.has(sc) && prices.get(sc) !== x.unit_price)
        out.push(
          `line ${r.line}: unit_price differs between sizes of ${x.style_code}-${x.colour_code} (one price per style colour)`,
        );
      prices.set(sc, x.unit_price);
      const { sku } = await ctx.sku(x.style_code, x.colour_code, x.size_code);
      if (!sku && !ctx.pendingSku(x.style_code, x.colour_code, x.size_code))
        out.push(
          `line ${r.line}: SKU ${x.style_code}-${x.colour_code}-${x.size_code} does not exist and is not in styles.csv`,
        );
      else if (sku && sku.status !== 'active')
        out.push(`line ${r.line}: SKU ${sku.skuCode} is ${sku.status}`);
    }
    return errs(out);
  },

  async status(u, ctx) {
    return (await ctx.purchaseOrder(u.key)) ? 'loaded' : 'new';
  },

  async load(u, ctx) {
    const d = u.records[0].data;
    const le = await ctx.legalEntity(d.legal_entity_code || DEFAULT_ENTITY);
    const sup = await ctx.supplier(d.supplier_code);
    if (!sup) throw new Error(`supplier ${d.supplier_code} is not loaded`);
    const term = d.payment_term_code ? await ctx.paymentTerm(d.payment_term_code) : null;
    const matrix = new Map();
    for (const r of u.records) {
      const x = r.data;
      const { styleColour, sku } = await ctx.sku(x.style_code, x.colour_code, x.size_code);
      if (!sku) throw new Error(`SKU ${x.style_code}-${x.colour_code}-${x.size_code} is not loaded`);
      if (!matrix.has(styleColour.id))
        matrix.set(styleColour.id, { styleColourId: styleColour.id, unitPrice: x.unit_price, sizes: [] });
      matrix.get(styleColour.id).sizes.push({ skuId: sku.id, qty: x.qty });
    }
    const po = await ctx.maker.post('/admin/src/purchase-orders/legacy-capture', {
      legacyPoNo: d.legacy_po_no,
      poType: d.po_type,
      supplierId: sup.id,
      legalEntityId: le.id,
      ...(d.currency ? { currency: d.currency } : {}),
      ...(d.incoterm ? { incoterm: d.incoterm } : {}),
      shipToLocationId: (await ctx.location(d.ship_to_location_code)).id,
      ...(term ? { paymentTermId: term.id } : {}),
      ...(d.po_date ? { poDate: d.po_date } : {}),
      exFactoryDate: d.ex_factory_date,
      status: d.status,
      notes: 'Captured at cut-over (in-flight PO)',
      matrix: [...matrix.values()],
    });
    ctx.forget(`po:${d.legacy_po_no}`);
    return {
      purchaseOrderId: po.id,
      poNo: po.poNo,
      lines: po.lines?.length ?? 0,
      totalAmount: po.totalAmount,
    };
  },
};
