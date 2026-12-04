// Spec §15 Performance: POS complete-sale p95 ≤ 1.5 s at 12 concurrent tills.
//
// 12 VUs, one per seeded till (register + enrolled device + open session + store staff). Each iteration rings a
// sale the way the ENZI Store till does: cart → 1–3 scanned lines → exact cash tender → complete (online, with the
// device token and an Idempotency-Key). The target is on the complete call; the other steps are reported too.
//
//   k6 run perf/pos-complete-sale.js            (DURATION=3m, THINK=0 by default)
import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';
import { API, headers, pick } from './lib/common.js';

const fx = JSON.parse(open(__ENV.FIXTURE || './.data/fixture.json'));
const TILLS = fx.tills.length; // 12

const completeMs = new Trend('pos_complete_ms', true);
const saleMs = new Trend('pos_sale_total_ms', true);
const salesDone = new Counter('pos_sales_completed');

export const options = {
  scenarios: {
    tills: {
      executor: 'constant-vus',
      vus: TILLS,
      duration: __ENV.DURATION || '3m',
    },
  },
  thresholds: {
    // The §15 target.
    pos_complete_ms: ['p(95)<=1500'],
    // Every completion succeeds (no tender mismatch, no stock or numbering error under concurrency).
    'checks{step:complete}': ['rate==1'],
    http_req_failed: ['rate<0.01'],
  },
};

export default function () {
  const till = fx.tills[(__VU - 1) % TILLS];
  const dev = { 'X-Device-Token': till.deviceToken };
  const t0 = Date.now();

  const cart = http.post(`${API}/store/pos/sales`, JSON.stringify({ sessionId: till.sessionId }), {
    headers: headers(till.token),
    tags: { name: 'pos_cart' },
  });
  if (!check(cart, { 'cart 201': (r) => r.status === 201 }, { step: 'cart' }))
    fail(`cart ${cart.status} ${cart.body}`);
  const saleId = cart.json('id');

  let sale;
  const lines = 1 + Math.floor(Math.random() * 3);
  for (let i = 0; i < lines; i++) {
    sale = http.post(
      `${API}/store/pos/sales/${saleId}/lines`,
      JSON.stringify({ barcode: pick(fx.posSkus).barcode, qty: 1 }),
      { headers: headers(till.token), tags: { name: 'pos_line' } },
    );
    check(sale, { 'line 200': (r) => r.status === 200 }, { step: 'line' });
  }
  const payable = sale.json('payableAmount');
  const pay = http.post(
    `${API}/store/pos/sales/${saleId}/payments`,
    JSON.stringify({ tenderType: 'cash', tendered: payable }),
    { headers: headers(till.token), tags: { name: 'pos_payment' } },
  );
  check(pay, { 'payment 200': (r) => r.status === 200 }, { step: 'payment' });

  const done = http.post(
    `${API}/store/pos/sales/${saleId}/complete`,
    JSON.stringify({ clientTimestamp: new Date().toISOString() }),
    { headers: headers(till.token, dev), tags: { name: 'pos_complete' } },
  );
  completeMs.add(done.timings.duration);
  if (
    check(
      done,
      { 'complete 200 with invoice': (r) => r.status === 200 && !!r.json('invoiceNo') },
      { step: 'complete' },
    )
  ) {
    salesDone.add(1);
    saleMs.add(Date.now() - t0);
  } else {
    console.error(`complete ${done.status} ${done.body}`);
  }
  if (__ENV.THINK) sleep(Number(__ENV.THINK));
}
