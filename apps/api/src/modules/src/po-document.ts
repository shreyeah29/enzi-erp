/**
 * PO document (spec §4.4 "PO document (PDF) sent to the supplier"). Rendered as a self-contained HTML page and stored
 * through FilesService; a PDF renderer can replace this behind the same function later [ASM: HTML until a PDF
 * provider is chosen]. The terms state that subcontracting is not allowed [OWN DQ 4.4].
 */
export interface PoDocumentData {
  poNo: string;
  revisionNo: number;
  poDate: string;
  poType: string;
  buyer: { code: string; name: string };
  supplier: { code: string; name: string; country: string };
  shipTo: { code: string; name: string };
  currency: string;
  incoterm: string | null;
  exFactoryDate: string | null;
  paymentTerm: string | null;
  contractNo: string | null;
  qtyTolerancePct: string;
  total: string;
  lines: {
    lineNo: number;
    item: string;
    description: string;
    size: string | null;
    qty: string;
    uom: string;
    unitPrice: string;
    amount: string;
    exFactoryDate: string | null;
    conversions: Record<string, string>;
  }[];
}

const esc = (s: unknown): string =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

export function renderPoDocument(d: PoDocumentData): string {
  const rows = d.lines
    .map(
      (
        l,
      ) => `<tr><td>${l.lineNo}</td><td>${esc(l.item)}</td><td>${esc(l.description)}</td><td>${esc(l.size ?? '')}</td>
<td class="n">${esc(l.qty)} ${esc(l.uom)}${
        Object.keys(l.conversions).length
          ? `<br><small>${Object.entries(l.conversions)
              .map(([u, q]) => `${esc(q)} ${esc(u)}`)
              .join(' / ')}</small>`
          : ''
      }</td><td class="n">${esc(l.unitPrice)}</td><td class="n">${esc(l.amount)}</td><td>${esc(l.exFactoryDate ?? d.exFactoryDate ?? '')}</td></tr>`,
    )
    .join('\n');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Purchase order ${esc(d.poNo)}</title>
<style>body{font-family:Helvetica,Arial,sans-serif;font-size:12px;margin:32px}table{border-collapse:collapse;width:100%}
th,td{border:1px solid #999;padding:4px 6px;text-align:left;vertical-align:top}td.n{text-align:right}h1{font-size:18px}</style></head>
<body>
<h1>Purchase order ${esc(d.poNo)}${d.revisionNo ? ` (revision ${d.revisionNo})` : ''}</h1>
<p><b>Buyer:</b> ${esc(d.buyer.name)} (${esc(d.buyer.code)})<br>
<b>Supplier:</b> ${esc(d.supplier.name)} (${esc(d.supplier.code)}, ${esc(d.supplier.country)})<br>
<b>Ship to:</b> ${esc(d.shipTo.name)} (${esc(d.shipTo.code)})<br>
<b>PO date:</b> ${esc(d.poDate)} &nbsp; <b>Type:</b> ${esc(d.poType)} &nbsp; <b>Currency:</b> ${esc(d.currency)}
 &nbsp; <b>Incoterm:</b> ${esc(d.incoterm ?? '-')}<br>
<b>Ex-factory date:</b> ${esc(d.exFactoryDate ?? '-')} &nbsp; <b>Payment terms:</b> ${esc(d.paymentTerm ?? '-')}
 &nbsp; <b>Contract:</b> ${esc(d.contractNo ?? '-')} &nbsp; <b>Quantity tolerance:</b> ${esc(d.qtyTolerancePct)}%</p>
<table><thead><tr><th>#</th><th>Item</th><th>Description</th><th>Size</th><th>Quantity</th><th>Unit price</th><th>Amount</th><th>Ex-factory</th></tr></thead>
<tbody>
${rows}
</tbody>
<tfoot><tr><td colspan="6"><b>Total</b></td><td class="n"><b>${esc(d.currency)} ${esc(d.total)}</b></td><td></td></tr></tfoot></table>
<h2>Terms</h2>
<ol>
<li>Subcontracting is not allowed. Goods must be produced at the supplier's own declared sites; inspections record the actual production site.</li>
<li>No shipment may leave without a passed final inspection and a quantity release by ENZI.</li>
<li>Prices are fixed per style colour and may only be changed by a written revision of this order.</li>
<li>Late delivery against the ex-factory date is subject to the penalty clause of the governing contract.</li>
</ol>
</body></html>`;
}
