import { uuidv7 } from '@enzi/domain-kernel';
import { expect } from 'vitest';
import { StockService } from '../../src/modules/inv/index.js';
import { type Harness, uniq } from './harness.js';
import { seedStock } from './inv.js';
import { cart, now, openSession, type PosWorld, post, posWorld, sellableStyle } from './pos.js';

/**
 * CTL fixtures. The store sale goes through POS; the other source records (online orders, fulfilments, returns, POs,
 * stock norms) are inserted directly so that each tile has a known value in this test's own legal entity.
 */
export const ctlApi = (p: string) => `/api/v1/admin/ctl${p}`;

export interface CtlWorld {
  pos: PosWorld;
  le: string;
  skus: { id: string; skuCode: string; barcode: string }[];
  saleId: string;
  /** Expected numbers for the business date (today, IST). */
  expected: {
    storeNet: string;
    onlineNet: string;
    storeOuts: { mum: number; del: number };
    onlineOuts: number;
    orders: [number, number, number];
    latePos: number;
    lateSuppliers: number;
    storeSold: number;
    onlineSold: number;
    onlineReturned: number;
  };
}

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
const daysFromToday = (d: number) => new Date(Date.now() + d * 86400_000).toISOString().slice(0, 10);

async function customer(h: Harness) {
  const id = uuidv7();
  await h.db.query(
    `INSERT INTO crm.customer (id, customer_no, created_channel, phone_hash) VALUES ($1,$2,'online',$3)`,
    [id, uniq('C'), uniq('H')],
  );
  return id;
}

async function styleColourOf(h: Harness, skuId: string) {
  return (await h.db.one<{ id: string }>(`SELECT style_colour_id AS id FROM pim.sku WHERE id = $1`, [skuId]))!
    .id;
}

async function onlineOrder(
  h: Harness,
  o: {
    customerId: string;
    skuId: string;
    qty: number;
    paidHoursAgo: number | null;
    lineStatus: string;
    loc: string;
  },
) {
  const id = uuidv7();
  const lineId = uuidv7();
  const total = (1050 * o.qty).toFixed(2);
  await h.db.query(
    `INSERT INTO om.online_order (id, order_no, customer_id, contact_phone, ship_to_name, ship_to_line1, ship_to_city,
       ship_to_state_code, ship_to_postal_code, place_of_supply_state, items_total, order_total, payment_due_at,
       payment_status, status, paid_at, placed_at)
     VALUES ($1,$2,$3,'+919800000000','Test','Line 1','Mumbai','27','400001','27',$4,$4,now(),$5,$6,$7,now())`,
    [
      id,
      uniq('OW'),
      o.customerId,
      total,
      o.paidHoursAgo === null ? 'pending' : 'paid',
      o.paidHoursAgo === null ? 'pending_payment' : 'confirmed',
      o.paidHoursAgo === null ? null : hoursAgo(o.paidHoursAgo),
    ],
  );
  await h.db.query(
    `INSERT INTO om.order_line (id, order_id, line_no, sku_id, style_colour_id, qty, unit_price, tax_rate_pct, tax_amount,
       line_total, fulfilment_location_id, status)
     VALUES ($1,$2,1,$3,$4,$5,1050,5,$6,$7,$8,$9)`,
    [
      lineId,
      id,
      o.skuId,
      await styleColourOf(h, o.skuId),
      o.qty,
      (50 * o.qty).toFixed(2),
      total,
      o.loc,
      o.lineStatus,
    ],
  );
  return { id, lineId };
}

async function supplier(h: Harness) {
  const id = uuidv7();
  await h.db.query(
    `INSERT INTO src.supplier (id, supplier_code, legal_name, supplier_type, country_code, currency, status)
     VALUES ($1,$2,$3,'factory','IN','INR','approved')`,
    [id, uniq('CS'), `Supplier ${uniq()}`],
  );
  return id;
}

async function purchaseOrder(
  h: Harness,
  le: string,
  supplierId: string,
  loc: string,
  exFactory: string,
  status: string,
) {
  const id = uuidv7();
  await h.db.query(
    `INSERT INTO src.purchase_order (id, po_no, legal_entity_id, supplier_id, po_type, currency, ship_to_location_id,
       ex_factory_date, status)
     VALUES ($1,$2,$3,$4,'finished_goods','INR',$5,$6,$7)`,
    [id, uniq('PO'), le, supplierId, loc, exFactory, status],
  );
  await h.db.query(
    `INSERT INTO src.po_line (id, po_id, line_no, qty_ordered, uom, unit_price, status)
     VALUES ($1,$2,1,100,'PCS',250,$3)`,
    [uuidv7(), id, status === 'closed' ? 'closed' : 'open'],
  );
  return id;
}

export async function ctlWorld(h: Harness): Promise<CtlWorld> {
  const pos = await posWorld(h);
  const { org } = pos;
  const le = org.legalEntities.in;
  const { skus } = await sellableStyle(h, pos, { stock: 5 });
  const [s0, s1, s2] = skus as [(typeof skus)[0], (typeof skus)[0], (typeof skus)[0]];

  // Store sale: 2 units at the Mumbai store, today.
  const sessionId = await openSession(h, pos);
  const saleId = await cart(h, pos, sessionId);
  await post(h, pos.staff, `/sales/${saleId}/lines`, { skuId: s0.id, qty: 2 }).expect(200);
  await post(h, pos.staff, `/sales/${saleId}/payments`, { tenderType: 'cash', tendered: '2100' }).expect(200);
  const done = await post(h, pos.staff, `/sales/${saleId}/complete`, { clientTimestamp: now() }, pos.device);
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  const storeNet = (await h.db.one<{ n: string }>(
    `SELECT round(sum(taxable_amount), 2)::text AS n FROM pos.sale_line WHERE sale_id = $1`,
    [saleId],
  ))!.n;

  // Stock-outs: Delhi carries S and M by norm with no stock (2); Mumbai carries L and has it (0).
  for (const [loc, sku] of [
    [org.locations.del, s0.id],
    [org.locations.del, s1.id],
    [org.locations.mum, s2.id],
  ] as const)
    await h.db.query(
      `INSERT INTO rpl.stock_norm (id, location_id, sku_id, min_qty, max_qty, valid_from) VALUES ($1,$2,$3,1,5,'2026-01-01')`,
      [uuidv7(), loc, sku],
    );

  // Online orders: unpaid (ignored), paid 2h / 30h / 72h ago (one per age bucket), and a shipped one.
  const cust = await customer(h);
  const wh = org.locations.wh;
  await onlineOrder(h, {
    customerId: cust,
    skuId: s1.id,
    qty: 1,
    paidHoursAgo: null,
    lineStatus: 'pending_payment',
    loc: wh,
  });
  const fresh = await onlineOrder(h, {
    customerId: cust,
    skuId: s1.id,
    qty: 2,
    paidHoursAgo: 2,
    lineStatus: 'allocated',
    loc: wh,
  });
  await onlineOrder(h, {
    customerId: cust,
    skuId: s0.id,
    qty: 1,
    paidHoursAgo: 30,
    lineStatus: 'confirmed',
    loc: wh,
  });
  await onlineOrder(h, {
    customerId: cust,
    skuId: s0.id,
    qty: 1,
    paidHoursAgo: 72,
    lineStatus: 'packed',
    loc: wh,
  });
  const shipped = await onlineOrder(h, {
    customerId: cust,
    skuId: s2.id,
    qty: 1,
    paidHoursAgo: 5,
    lineStatus: 'shipped',
    loc: wh,
  });
  // Online stock-out: the warehouse carries M, and the 2h order reserves all of it.
  await seedStock(h, s1.id, wh, 2);
  await h.app.get(StockService).reserve({
    skuId: s1.id,
    locationId: wh,
    qty: 2,
    sourceType: 'online_order_line',
    sourceId: fresh.lineId,
    expiresAt: null,
  });
  // Dispatched today: 1 unit of L, ₹1050 including ₹50 GST → ₹1000 net.
  const fId = uuidv7();
  await h.db.query(
    `INSERT INTO om.fulfilment (id, fulfilment_no, order_id, location_id, status, shipped_at) VALUES ($1,$2,$3,$4,'handed_over',now())`,
    [fId, uniq('FW'), shipped.id, wh],
  );
  await h.db.query(
    `INSERT INTO om.fulfilment_line (id, fulfilment_id, order_line_id, qty) VALUES ($1,$2,$3,1)`,
    [uuidv7(), fId, shipped.lineId],
  );
  // ...and returned: received back at the warehouse today.
  const retId = uuidv7();
  await h.db.query(
    `INSERT INTO rtn.return_request (id, return_no, channel, customer_id, original_type, original_id, location_id, status, received_at)
     VALUES ($1,$2,'online',$3,'online_order',$4,$5,'received',now())`,
    [retId, uniq('RW'), cust, shipped.id, wh],
  );
  await h.db.query(
    `INSERT INTO rtn.return_line (id, return_id, line_no, sku_id, qty, qty_received) VALUES ($1,$2,1,$3,1,1)`,
    [uuidv7(), retId, s2.id],
  );

  // POs: supplier A has one late (approved, past) and one future; supplier B one late in production; a closed past PO.
  const a = await supplier(h);
  const b = await supplier(h);
  await purchaseOrder(h, le, a, wh, daysFromToday(-10), 'approved');
  await purchaseOrder(h, le, a, wh, daysFromToday(20), 'issued');
  await purchaseOrder(h, le, b, wh, daysFromToday(-3), 'in_production');
  await purchaseOrder(h, le, b, wh, daysFromToday(-30), 'closed');

  return {
    pos,
    le,
    skus,
    saleId,
    expected: {
      storeNet,
      onlineNet: '1000.00',
      storeOuts: { mum: 0, del: 2 },
      onlineOuts: 1,
      orders: [1, 1, 1],
      latePos: 2,
      lateSuppliers: 2,
      storeSold: 2,
      onlineSold: 1,
      onlineReturned: 1,
    },
  };
}

/** The next Monday 07:00 IST strictly after now, plus `plusMinutes`. */
export function nextMonday0700Ist(plusMinutes = 0): Date {
  const IST = 5.5 * 3600_000;
  const wall = new Date(Date.now() + IST);
  const d = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate(), 7, 0));
  while (d.getUTCDay() !== 1 || d.getTime() <= wall.getTime()) d.setUTCDate(d.getUTCDate() + 1);
  return new Date(d.getTime() - IST + plusMinutes * 60_000);
}
