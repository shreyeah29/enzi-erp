import type { Db } from '../../platform/db/db.js';
import { AppError } from '../../platform/errors/app-error.js';
import type { ReportCode } from './ctl.schemas.js';
import { addDays, monthStart } from './dates.js';

/**
 * The four scheduled packs (spec §4.18 [OWN DQ 11.9]): content builders over rpt views and the HTML / CSV renderers.
 * [ASM] PDF and XLSX (§4.18) are produced as print-ready HTML and CSV until the headless-Chromium / exceljs
 * renderers (§7.10) are added behind the same `render` step.
 */
export interface Section {
  title: string;
  columns: string[];
  rows: (string | number | null)[][];
}
export interface PackContent {
  title: string;
  period: string;
  summary: Record<string, string | number | null>;
  summaryText: string;
  sections: Section[];
}
export interface PackParams {
  businessDate?: string;
  from?: string;
  to?: string;
  legalEntityId?: string | null;
}

export const PACKS: Record<ReportCode, { title: string; permission: string }> = {
  DAILY_SALES: { title: 'Daily sales summary', permission: 'ctl.pack.sales.view' },
  WEEKLY_STOCK_HEALTH: { title: 'Weekly stock health', permission: 'ctl.pack.stock.view' },
  WEEKLY_SUPPLIER_PERF: { title: 'Weekly supplier performance', permission: 'ctl.pack.supplier.view' },
  MONTHLY_PNL_PACK: { title: 'Monthly P&L pack', permission: 'ctl.pack.pnl.view' },
};

/** Default parameters for a pack produced for a slot on `date` (the IST date of the run). */
export function defaultParams(code: ReportCode, date: string, given: PackParams = {}): PackParams {
  if (code === 'DAILY_SALES') return { businessDate: given.businessDate ?? addDays(date, -1) };
  if (code === 'MONTHLY_PNL_PACK') {
    const to = given.to ?? addDays(monthStart(date), -1);
    return { from: given.from ?? monthStart(to), to };
  }
  const to = given.to ?? addDays(date, -1);
  return { from: given.from ?? addDays(to, -6), to };
}

const le = (p: PackParams, params: unknown[], col = 'v.legal_entity_id') => {
  if (!p.legalEntityId) return 'TRUE';
  params.push(p.legalEntityId);
  return `${col} = $${params.length}`;
};
const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const pct = (a: number, b: number) => (b > 0 ? ((a / b) * 100).toFixed(1) : null);

export async function buildPack(db: Db, code: ReportCode, p: PackParams): Promise<PackContent> {
  switch (code) {
    case 'DAILY_SALES':
      return dailySales(db, p);
    case 'WEEKLY_STOCK_HEALTH':
      return stockHealth(db, p);
    case 'WEEKLY_SUPPLIER_PERF':
      return supplierPerf(db, p);
    case 'MONTHLY_PNL_PACK':
      return pnl(db, p);
  }
}

async function dailySales(db: Db, p: PackParams): Promise<PackContent> {
  const d = p.businessDate!;
  const params: unknown[] = [d];
  const w = le(p, params);
  const mp: unknown[] = [d, monthStart(d)];
  const mw = le(p, mp);
  const byLoc = await db.query<Record<string, string>>(
    `SELECT v.channel, l.code, l.name, sum(v.qty)::text AS units, count(DISTINCT v.source_id)::text AS docs,
            round(sum(v.net_amount), 2)::text AS net, round(sum(v.tax_amount), 2)::text AS tax
     FROM rpt.ctl_sales_line_v v JOIN org.location l ON l.id = v.location_id
     WHERE v.business_date = $1 AND ${w} GROUP BY v.channel, l.code, l.name ORDER BY v.channel DESC, l.code`,
    params,
  );
  const mtd = await db.query<Record<string, string>>(
    `SELECT v.channel, sum(v.qty)::text AS units, round(sum(v.net_amount), 2)::text AS net
     FROM rpt.ctl_sales_line_v v WHERE v.business_date BETWEEN $2 AND $1 AND ${mw} GROUP BY v.channel ORDER BY v.channel DESC`,
    mp,
  );
  const ret = await db.query<Record<string, string>>(
    `SELECT v.channel, sum(v.qty)::text AS units, round(sum(v.net_amount), 2)::text AS net
     FROM rpt.ctl_return_line_v v WHERE v.return_date = $1 AND ${w} GROUP BY v.channel ORDER BY v.channel DESC`,
    params,
  );
  const tot = (c: string) =>
    byLoc.filter((r) => r.channel === c).reduce((a, r) => a + Math.round(n(r.net) * 100), 0) / 100;
  const store = tot('store');
  const online = tot('online');
  const mtdTotal = mtd.reduce((a, r) => a + n(r.net), 0);
  return {
    title: PACKS.DAILY_SALES.title,
    period: d,
    summary: {
      storeNetSales: store.toFixed(2),
      onlineNetSales: online.toFixed(2),
      totalNetSales: (store + online).toFixed(2),
      units: byLoc.reduce((a, r) => a + n(r.units), 0),
      monthToDateNetSales: mtdTotal.toFixed(2),
    },
    summaryText: `Net sales (excl. GST) ${(store + online).toFixed(2)}: store ${store.toFixed(2)}, online ${online.toFixed(2)}. Month to date ${mtdTotal.toFixed(2)}.`,
    sections: [
      {
        title: 'Net sales by channel and location (excluding GST; online at dispatch)',
        columns: ['Channel', 'Location', 'Name', 'Units', 'Documents', 'Net sales', 'GST'],
        rows: byLoc.map((r) => [r.channel!, r.code!, r.name!, n(r.units), n(r.docs), r.net!, r.tax!]),
      },
      {
        title: `Month to date (${monthStart(d)} to ${d})`,
        columns: ['Channel', 'Units', 'Net sales'],
        rows: mtd.map((r) => [r.channel!, n(r.units), r.net!]),
      },
      {
        title: 'Returns',
        columns: ['Channel', 'Units', 'Value'],
        rows: ret.map((r) => [r.channel!, n(r.units), r.net!]),
      },
    ],
  };
}

/** [ASM OD-39] Aged stock: last receipt more than 90 days ago. Dead stock: no sale and no receipt in 90 days. */
const AGE_DAYS = 90;
const COVER_WINDOW = 28;

async function stockHealth(db: Db, p: PackParams): Promise<PackContent> {
  const to = p.to!;
  const params: unknown[] = [to, addDays(to, -(COVER_WINDOW - 1)), addDays(to, -AGE_DAYS)];
  const w = le(p, params);
  const rows = await db.query<Record<string, string | null>>(
    `WITH sold AS (
       SELECT v.sku_id, v.location_id, sum(v.qty) AS q FROM rpt.ctl_sales_line_v v
       WHERE v.qty > 0 AND v.business_date BETWEEN $2 AND $1 GROUP BY v.sku_id, v.location_id)
     SELECT coalesce(v.season_code, '(no season)') AS season, count(*)::text AS lines, sum(v.on_hand)::text AS on_hand,
            coalesce(sum(s.q), 0)::text AS sold,
            coalesce(sum(v.on_hand) FILTER (WHERE a.last_receipt_at < $3::date), 0)::text AS aged,
            coalesce(sum(v.on_hand) FILTER (WHERE (a.last_sale_at IS NULL OR a.last_sale_at < $3::date)
                                              AND (a.last_receipt_at IS NULL OR a.last_receipt_at < $3::date)), 0)::text AS dead
     FROM rpt.ctl_stock_position_v v
     LEFT JOIN rpt.ctl_stock_age_v a ON a.sku_id = v.sku_id AND a.location_id = v.location_id
     LEFT JOIN sold s ON s.sku_id = v.sku_id AND s.location_id = v.location_id
     WHERE v.on_hand > 0 AND ${w}
     GROUP BY 1 ORDER BY 1`,
    params,
  );
  const cover = (onHand: number, sold: number) =>
    sold > 0 ? (onHand / (sold / COVER_WINDOW)).toFixed(1) : null;
  const totals = rows.reduce(
    (a, r) => ({
      onHand: a.onHand + n(r.on_hand),
      sold: a.sold + n(r.sold),
      aged: a.aged + n(r.aged),
      dead: a.dead + n(r.dead),
    }),
    { onHand: 0, sold: 0, aged: 0, dead: 0 },
  );
  const lp: unknown[] = [];
  const lw = le(p, lp);
  const loc = await db.query<Record<string, string>>(
    `SELECT v.location_code AS code, v.location_type AS type, sum(v.on_hand)::text AS on_hand, count(*)::text AS lines
     FROM rpt.ctl_stock_position_v v WHERE v.on_hand > 0 AND ${lw} GROUP BY 1, 2 ORDER BY 1`,
    lp,
  );
  return {
    title: PACKS.WEEKLY_STOCK_HEALTH.title,
    period: `${p.from} to ${to}`,
    summary: {
      unitsOnHand: totals.onHand,
      coverDays: cover(totals.onHand, totals.sold),
      agedUnits: totals.aged,
      deadUnits: totals.dead,
    },
    summaryText: `${totals.onHand} units on hand; cover ${cover(totals.onHand, totals.sold) ?? 'n/a'} days on the last ${COVER_WINDOW} days' sales; ${totals.aged} aged and ${totals.dead} dead units.`,
    sections: [
      {
        title: `Stock health by season (cover on ${COVER_WINDOW}-day sales; aged / dead = ${AGE_DAYS} days)`,
        columns: [
          'Season',
          'SKU-locations',
          'On hand',
          `Sold ${COVER_WINDOW}d`,
          'Cover (days)',
          'Aged units',
          'Dead units',
        ],
        rows: rows.map((r) => [
          r.season!,
          n(r.lines),
          n(r.on_hand),
          n(r.sold),
          cover(n(r.on_hand), n(r.sold)),
          n(r.aged),
          n(r.dead),
        ]),
      },
      {
        title: 'Stock by location',
        columns: ['Location', 'Type', 'SKUs', 'On hand'],
        rows: loc.map((r) => [r.code!, r.type!, n(r.lines), n(r.on_hand)]),
      },
    ],
  };
}

async function supplierPerf(db: Db, p: PackParams): Promise<PackContent> {
  const params: unknown[] = [p.from, p.to];
  const w = le(p, params);
  const shipped = await db.query<Record<string, string>>(
    `SELECT v.supplier_id, count(*)::text AS lines,
            count(*) FILTER (WHERE (v.first_shipped_at AT TIME ZONE 'Asia/Kolkata')::date <= v.ex_factory_date)::text AS on_time
     FROM rpt.ctl_po_line_v v
     WHERE (v.first_shipped_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 AND ${w} GROUP BY v.supplier_id`,
    params,
  );
  const received = await db.query<Record<string, string>>(
    `SELECT v.supplier_id, sum(greatest(v.qty_ordered - v.qty_cancelled - v.qty_received, 0))::text AS short,
            sum(v.qty_ordered - v.qty_cancelled)::text AS due
     FROM rpt.ctl_po_line_v v
     WHERE (v.last_received_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 AND ${w} GROUP BY v.supplier_id`,
    params,
  );
  const insp = await db.query<Record<string, string>>(
    `SELECT v.supplier_id, count(*)::text AS total, count(*) FILTER (WHERE v.result = 'pass')::text AS pass
     FROM rpt.ctl_inspection_v v
     WHERE (v.performed_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 AND ${w} GROUP BY v.supplier_id`,
    params,
  );
  const pen = await db.query<Record<string, string>>(
    `SELECT v.supplier_id, v.penalty_currency AS cur, round(sum(v.penalty_amount), 2)::text AS amount, count(*)::text AS delays
     FROM rpt.ctl_production_penalty_v v
     WHERE v.detected_on BETWEEN $1 AND $2 AND v.penalty_status IN ('calculated','confirmed','posted') AND ${w}
     GROUP BY v.supplier_id, v.penalty_currency`,
    params,
  );
  const latep: unknown[] = [p.to];
  const latew = le(p, latep);
  const late = await db.query<Record<string, string>>(
    `SELECT v.supplier_id, count(DISTINCT v.po_id)::text AS pos FROM rpt.ctl_po_line_v v
     WHERE v.po_status IN ('approved','issued','in_production','partially_shipped')
       AND v.line_status NOT IN ('shipped','closed','cancelled') AND v.open_qty > 0 AND v.ex_factory_date <= $1::date
       AND ${latew} GROUP BY v.supplier_id`,
    latep,
  );
  const ids = [
    ...new Set(
      [...shipped, ...received, ...insp, ...pen, ...late].map((r) => r.supplier_id!).filter(Boolean),
    ),
  ];
  const names = ids.length
    ? await db.query<{ id: string; supplier_code: string; legal_name: string }>(
        `SELECT id, supplier_code, legal_name FROM rpt.fin_supplier WHERE id = ANY($1::uuid[])`,
        [ids],
      )
    : [];
  const by = <T extends Record<string, string>>(xs: T[], id: string) => xs.find((x) => x.supplier_id === id);
  const rows = ids
    .map((id) => {
      const s = by(shipped, id);
      const r = by(received, id);
      const i = by(insp, id);
      const pens = pen.filter((x) => x.supplier_id === id);
      const nm = names.find((x) => x.id === id);
      return [
        nm?.supplier_code ?? id,
        nm?.legal_name ?? '',
        n(s?.lines),
        pct(n(s?.on_time), n(s?.lines)),
        n(i?.total),
        pct(n(i?.pass), n(i?.total)),
        pct(n(r?.short), n(r?.due)),
        pens.map((x) => `${x.cur ?? ''} ${x.amount}`.trim()).join('; ') || null,
        n(by(late, id)?.pos),
      ] as (string | number | null)[];
    })
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const allLines = shipped.reduce((a, x) => a + n(x.lines), 0);
  const allOnTime = shipped.reduce((a, x) => a + n(x.on_time), 0);
  const allInsp = insp.reduce((a, x) => a + n(x.total), 0);
  const allPass = insp.reduce((a, x) => a + n(x.pass), 0);
  return {
    title: PACKS.WEEKLY_SUPPLIER_PERF.title,
    period: `${p.from} to ${p.to}`,
    summary: {
      suppliers: rows.length,
      onTimePct: pct(allOnTime, allLines),
      inspectionPassPct: pct(allPass, allInsp),
      latePos: late.reduce((a, x) => a + n(x.pos), 0),
    },
    summaryText: `${rows.length} suppliers. On time ${pct(allOnTime, allLines) ?? 'n/a'}%, inspection pass rate ${pct(allPass, allInsp) ?? 'n/a'}%.`,
    sections: [
      {
        title: 'Supplier performance (on time = shipped by the ex-factory date)',
        columns: [
          'Supplier',
          'Name',
          'Lines shipped',
          'On time %',
          'Inspections',
          'Pass %',
          'Shortage %',
          'Penalties',
          'Late POs open',
        ],
        rows,
      },
    ],
  };
}

async function pnl(db: Db, p: PackParams): Promise<PackContent> {
  if (!p.legalEntityId)
    throw AppError.rule('CTL_PNL_ENTITY_REQUIRED', 'The P&L pack is produced per legal entity');
  const params: unknown[] = [p.from, p.to];
  const w = le(p, params);
  const accounts = await db.query<Record<string, string>>(
    `SELECT v.account_type, v.account_code, v.account_name, round(sum(v.amount), 2)::text AS amount
     FROM rpt.ctl_gl_pnl_v v WHERE v.journal_date BETWEEN $1 AND $2 AND ${w}
     GROUP BY 1, 2, 3 HAVING sum(v.amount) <> 0 ORDER BY v.account_type DESC, v.account_code`,
    params,
  );
  const channels = await db.query<Record<string, string>>(
    `SELECT coalesce(v.channel, '(none)') AS channel,
            round(coalesce(sum(v.amount) FILTER (WHERE v.account_type = 'income'), 0), 2)::text AS income,
            round(coalesce(sum(v.amount) FILTER (WHERE v.account_type = 'expense'), 0), 2)::text AS expense
     FROM rpt.ctl_gl_pnl_v v WHERE v.journal_date BETWEEN $1 AND $2 AND ${w} GROUP BY 1 ORDER BY 1`,
    params,
  );
  const stores = await db.query<Record<string, string>>(
    `SELECT coalesce(l.code, '(none)') AS code,
            round(coalesce(sum(v.amount) FILTER (WHERE v.account_type = 'income'), 0), 2)::text AS income,
            round(coalesce(sum(v.amount) FILTER (WHERE v.account_type = 'expense'), 0), 2)::text AS expense
     FROM rpt.ctl_gl_pnl_v v LEFT JOIN org.location l ON l.id = v.location_id
     WHERE v.journal_date BETWEEN $1 AND $2 AND ${w} GROUP BY 1 ORDER BY 1`,
    params,
  );
  const sum = (t: string) =>
    accounts.filter((a) => a.account_type === t).reduce((a, r) => a + Math.round(n(r.amount) * 100), 0) / 100;
  const income = sum('income');
  const expense = sum('expense');
  const net = (r: Record<string, string>) => (n(r.income) - n(r.expense)).toFixed(2);
  return {
    title: PACKS.MONTHLY_PNL_PACK.title,
    period: `${p.from} to ${p.to}`,
    summary: {
      income: income.toFixed(2),
      expense: expense.toFixed(2),
      netProfit: (income - expense).toFixed(2),
    },
    summaryText: `Income ${income.toFixed(2)}, expenses ${expense.toFixed(2)}, net profit ${(income - expense).toFixed(2)} (functional currency).`,
    sections: [
      {
        title: 'Profit and loss by account',
        columns: ['Type', 'Account', 'Name', 'Amount'],
        rows: accounts.map((a) => [a.account_type!, a.account_code!, a.account_name!, a.amount!]),
      },
      {
        title: 'By channel',
        columns: ['Channel', 'Income', 'Expense', 'Net'],
        rows: channels.map((r) => [r.channel!, r.income!, r.expense!, net(r)]),
      },
      {
        title: 'By location',
        columns: ['Location', 'Income', 'Expense', 'Net'],
        rows: stores.map((r) => [r.code!, r.income!, r.expense!, net(r)]),
      },
    ],
  };
}

// ---------- renderers ----------

const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

export function renderHtml(c: PackContent, meta: { entity: string; generatedAt: string }): string {
  const sections = c.sections
    .map(
      (s) => `<h2>${esc(s.title)}</h2>
<table><thead><tr>${s.columns.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
<tbody>${
        s.rows.length
          ? s.rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v ?? '')}</td>`).join('')}</tr>`).join('\n')
          : `<tr><td colspan="${s.columns.length}">No data</td></tr>`
      }</tbody></table>`,
    )
    .join('\n');
  const summary = Object.entries(c.summary)
    .map(([k, v]) => `<li><b>${esc(k)}</b>: ${esc(v ?? 'n/a')}</li>`)
    .join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(c.title)} ${esc(c.period)}</title>
<style>body{font-family:system-ui,sans-serif;margin:24px}table{border-collapse:collapse;margin-bottom:16px}
th,td{border:1px solid #ccc;padding:4px 8px;text-align:left}th{background:#f3f3f3}@page{size:A4 landscape}</style></head>
<body><h1>ENZI: ${esc(c.title)}</h1><p>Period: ${esc(c.period)}. Scope: ${esc(meta.entity)}. Generated ${esc(meta.generatedAt)}.</p>
<p>${esc(c.summaryText)}</p><ul>${summary}</ul>
${sections}
</body></html>`;
}

const csvCell = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function renderCsv(c: PackContent): string {
  const lines: string[] = [[c.title, c.period].map(csvCell).join(',')];
  for (const s of c.sections) {
    lines.push('', csvCell(s.title), s.columns.map(csvCell).join(','));
    for (const r of s.rows) lines.push(r.map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
