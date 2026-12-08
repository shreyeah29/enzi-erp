// Reconciliation (spec §15 "reconcile"): compare what the source files say with what the system holds, read back
// through the API. Counts per entity; open PO quantity and value per PO; opening stock quantity and value per location.
// Every check is a line { entity, scope, measure, source, system, status }.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { q } from './api.mjs';
import { fromUnits, mulUnits, toUnits } from './checks.mjs';
import { readCsv } from './csv.mjs';
import { byEntity } from '../loaders/index.mjs';
import { openingLines } from '../loaders/opening-stock.mjs';

const istStart = (d) => Date.parse(`${d}T00:00:00+05:30`);

export async function reconcile(ctx, dir) {
  const lines = [];
  const add = (entity, scope, measure, source, system) =>
    lines.push({
      entity,
      scope,
      measure,
      source: String(source),
      system: String(system),
      status: String(source) === String(system) ? 'MATCH' : 'MISMATCH',
    });
  const rows = (entity) => {
    const l = byEntity(entity);
    const p = join(dir, l.file);
    return existsSync(p) ? readCsv(p).records.map((r) => r.data) : null;
  };
  const uniq = (xs) => [...new Set(xs)];

  // ---------- HSN and tax rules ----------
  const hsn = rows('hsn');
  if (hsn) {
    let found = 0;
    let rules = 0;
    for (const d of hsn) {
      const h = await ctx.hsn(d.hsn_code);
      if (!h) continue;
      found++;
      const rs = await ctx.maker.get(`/admin/tax/rate-rules${q({ hsnCodeId: h.id })}`);
      if (rs.some((r) => r.effectiveFrom?.slice(0, 10) === d.effective_from && r.status === 'approved'))
        rules++;
    }
    add('hsn', 'all', 'hsn codes', uniq(hsn.map((d) => d.hsn_code)).length, found);
    add('hsn', 'all', 'approved rate rules', hsn.length, rules);
  }

  // ---------- suppliers ----------
  const sups = rows('suppliers');
  if (sups) {
    let found = 0;
    let approved = 0;
    let banks = 0;
    for (const d of sups) {
      const s = await ctx.supplier(d.supplier_code);
      if (!s) continue;
      found++;
      if (d.status === 'approved' && s.status === 'approved') approved++;
      if (d.bank_account_no) {
        const b = await ctx.maker.get(`/admin/src/suppliers/${s.id}/bank-account`);
        if (b.active && b.active.accountNoMasked.endsWith(d.bank_account_no.replace(/[\s-]/g, '').slice(-4)))
          banks++;
      }
    }
    add('suppliers', 'all', 'suppliers', sups.length, found);
    add(
      'suppliers',
      'all',
      'approved suppliers',
      sups.filter((d) => d.status === 'approved').length,
      approved,
    );
    add('suppliers', 'all', 'verified bank accounts', sups.filter((d) => d.bank_account_no).length, banks);
  }

  // ---------- size scales and colours ----------
  const scales = rows('size-scales');
  if (scales) {
    let found = 0;
    let sizes = 0;
    for (const code of uniq(scales.map((d) => d.scale_code))) {
      const s = await ctx.scale(code);
      if (!s) continue;
      found++;
      const want = scales.filter((d) => d.scale_code === code).map((d) => d.size_code);
      sizes += s.sizes.filter((z) => want.includes(z.code)).length;
    }
    add('size-scales', 'all', 'size scales', uniq(scales.map((d) => d.scale_code)).length, found);
    add('size-scales', 'all', 'sizes', scales.length, sizes);
  }
  const cols = rows('colours');
  if (cols) {
    let found = 0;
    for (const d of cols) if (await ctx.colour(d.colour_code)) found++;
    add('colours', 'all', 'colours', cols.length, found);
  }

  // ---------- styles, SKUs and barcodes ----------
  const styles = rows('styles');
  if (styles) {
    let sFound = 0;
    let cFound = 0;
    let skuWant = 0;
    let skuFound = 0;
    let barcoded = 0;
    for (const code of uniq(styles.map((d) => d.style_code))) {
      const st = await ctx.style(code);
      const mine = styles.filter((d) => d.style_code === code);
      const scale = await ctx.scale(mine[0].size_scale_code);
      skuWant += mine.length * (scale?.sizes.length ?? 0);
      if (!st) continue;
      sFound++;
      for (const d of mine) {
        const scCode = `${code}-${d.colour_code}`;
        if (!st.colours.some((c) => c.code === scCode)) continue;
        cFound++;
        const skus = st.skus.filter((k) => k.styleColourCode === scCode);
        skuFound += skus.length;
        barcoded += skus.filter((k) => k.primaryBarcode).length;
      }
    }
    add('styles', 'all', 'styles', uniq(styles.map((d) => d.style_code)).length, sFound);
    add('styles', 'all', 'style colours', styles.length, cFound);
    add('styles', 'all', 'SKUs (colours x sizes)', skuWant, skuFound);
    add('styles', 'all', 'SKUs with a primary barcode', skuWant, barcoded);
  }
  const bcs = rows('barcodes');
  if (bcs) {
    let found = 0;
    for (const d of bcs) {
      const hit = await ctx.maker.find(`/admin/pim/barcodes/${encodeURIComponent(d.barcode)}`);
      if (hit && hit.skuCode === `${d.style_code}-${d.colour_code}-${d.size_code}`) found++;
    }
    add('barcodes', 'all', 'barcodes on the right SKU', bcs.length, found);
  }

  // ---------- prices ----------
  const prices = rows('prices');
  if (prices) {
    for (const list of uniq(prices.map((d) => d.price_list))) {
      const items = await ctx.maker.get(`/admin/pim/reports/price-list/${list}`);
      const mine = prices.filter((d) => d.price_list === list);
      let found = 0;
      for (const d of mine) {
        const code = `${d.style_code}-${d.colour_code}${d.size_code ? `-${d.size_code}` : ''}`;
        if (
          items.some(
            (i) =>
              i.itemCode === code &&
              (i.level === 'sku') === !!d.size_code &&
              toUnits(i.price) === toUnits(d.price) &&
              Date.parse(i.validFrom) >= istStart(d.valid_from),
          )
        )
          found++;
      }
      add('prices', list, 'approved prices in force or scheduled', mine.length, found);
    }
  }

  // ---------- in-flight POs: count, open quantity and value per PO ----------
  const pos = rows('in-flight-pos');
  if (pos) {
    let found = 0;
    let qtyS = 0n;
    let qtyD = 0n;
    let valS = 0n;
    let valD = 0n;
    for (const no of uniq(pos.map((d) => d.legacy_po_no))) {
      const mine = pos.filter((d) => d.legacy_po_no === no);
      const sQty = mine.reduce((s, d) => s + toUnits(d.qty), 0n);
      const sVal = mine.reduce((s, d) => s + mulUnits(d.qty, d.unit_price), 0n);
      qtyS += sQty;
      valS += sVal;
      const po = await ctx.purchaseOrder(no);
      let dQty = 0n;
      let dVal = 0n;
      if (po) {
        found++;
        for (const l of po.lines) {
          dQty += toUnits(l.qtyOpen);
          dVal += mulUnits(l.qtyOpen, l.unitPrice);
        }
        add('in-flight-pos', no, 'legacy_capture flag', 'true', String(po.legacyCapture));
        add('in-flight-pos', no, 'lines', mine.length, po.lines.length);
      }
      qtyD += dQty;
      valD += dVal;
      add('in-flight-pos', no, 'open qty', fromUnits(sQty), fromUnits(dQty));
      add('in-flight-pos', no, 'open value', fromUnits(sVal), fromUnits(dVal));
    }
    add('in-flight-pos', 'all', 'purchase orders', uniq(pos.map((d) => d.legacy_po_no)).length, found);
    add('in-flight-pos', 'all', 'open qty', fromUnits(qtyS), fromUnits(qtyD));
    add('in-flight-pos', 'all', 'open value', fromUnits(valS), fromUnits(valD));
  }

  // ---------- opening stock: quantity and value per location ----------
  const stock = rows('opening-stock');
  if (stock) {
    for (const code of uniq(stock.map((d) => d.location_code))) {
      const mine = stock.filter((d) => d.location_code === code);
      const sQty = mine.reduce((s, d) => s + toUnits(d.qty), 0n);
      const sVal = mine.reduce((s, d) => s + mulUnits(d.qty, d.unit_cost), 0n);
      const loc = await ctx.location(code);
      let pQty = 0n;
      let pVal = 0n;
      let onHand = 0n;
      if (loc) {
        ctx.forget(`opening:${loc.id}`);
        const opening = await openingLines(ctx, loc.id);
        // Posted value comes from the ledger: the stock movements each posted OPENING_STOCK adjustment wrote.
        for (const adjId of uniq(
          [...opening.values()].filter((o) => o.status === 'posted').map((o) => o.adjustmentId),
        )) {
          const moves = await ctx.maker.get(
            `/admin/inv/movements${q({ sourceType: 'inv.adjustment', sourceId: adjId, limit: 1000 })}`,
          );
          for (const m of moves) {
            pQty += toUnits(m.qty);
            pVal += toUnits(m.value);
          }
        }
        // On hand now, for the location / bin / SKU / status combinations in the file.
        const bins = await ctx.bins(loc.id);
        const defaultBin = bins.find((b) => b.isDefault)?.id;
        const balances = await ctx.maker.get(`/admin/inv/stock${q({ locationId: loc.id, limit: 2000 })}`);
        for (const d of mine) {
          const { sku } = await ctx.sku(d.style_code, d.colour_code, d.size_code);
          if (!sku) continue;
          const binId = d.bin_code ? bins.find((b) => b.code === d.bin_code)?.id : defaultBin;
          for (const b of balances)
            if (b.skuId === sku.id && b.binId === binId && b.stockStatus === d.stock_status)
              onHand += toUnits(b.qtyOnHand);
        }
      }
      add('opening-stock', code, 'qty posted', fromUnits(sQty), fromUnits(pQty));
      add('opening-stock', code, 'value posted', fromUnits(sVal), fromUnits(pVal));
      add('opening-stock', code, 'qty on hand now', fromUnits(sQty), fromUnits(onHand));
    }
  }
  return lines;
}
