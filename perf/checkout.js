// Spec §15 Performance: checkout 50 req/s.
//
// An open model (constant arrival rate): 50 checkouts start every second whatever the latency, as storefront traffic
// would. Each iteration is a signed-in customer's cart (POST /commerce/cart, 1–2 lines) followed by
// POST /commerce/checkout, which prices the cart, reserves warehouse stock and opens a gateway order. The rate is
// counted on checkout calls; the cart call is extra load on top.
//
// [ASM] §15 states only the rate. The latency bound (p95 ≤ 2 s on checkout) and the 1 % error budget are ours, so
// that "sustains 50/s" cannot pass with a backlog or failures.
//
//   k6 run perf/checkout.js                     (RATE=50, DURATION=1m by default)
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { API, headers, pick } from './lib/common.js';

const fx = JSON.parse(open(__ENV.FIXTURE || './.data/fixture.json'));
const RATE = Number(__ENV.RATE || 50);

const checkoutMs = new Trend('checkout_ms', true);
const checkoutsOk = new Counter('checkouts_ok');

export const options = {
  scenarios: {
    checkout: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: __ENV.DURATION || '1m',
      preAllocatedVUs: 100,
      maxVUs: 400,
    },
  },
  thresholds: {
    // Sustained 50/s: no iteration dropped for lack of VUs (i.e. the server kept up) and ≥ 95 % of the offered
    // checkouts succeeded.
    dropped_iterations: ['count<=' + Math.ceil(RATE * 0.01 * 60)],
    'checks{step:checkout}': ['rate>=0.99'],
    checkouts_ok: [`rate>=${RATE * 0.95}`],
    checkout_ms: ['p(95)<=2000'],
    http_req_failed: ['rate<0.01'],
  },
};

export default function () {
  const customer = pick(fx.customers);
  const lines = [{ skuId: pick(fx.onlineSkus), qty: 1 }];
  if (Math.random() < 0.5) {
    const other = pick(fx.onlineSkus);
    if (other !== lines[0].skuId) lines.push({ skuId: other, qty: 1 });
  }
  const cart = http.post(`${API}/commerce/cart`, JSON.stringify({ lines }), {
    headers: headers(customer.token),
    tags: { name: 'commerce_cart' },
  });
  if (!check(cart, { 'cart 201': (r) => r.status === 201 }, { step: 'cart' })) {
    console.error(`cart ${cart.status} ${cart.body}`);
    return;
  }
  const res = http.post(
    `${API}/commerce/checkout`,
    JSON.stringify({
      cartToken: cart.json('cartToken'),
      shipTo: {
        name: 'Perf Customer',
        line1: '12 Linking Road',
        city: 'Mumbai',
        stateCode: '27',
        postalCode: '400050',
      },
      paymentMethod: 'upi',
    }),
    { headers: headers(customer.token), tags: { name: 'commerce_checkout' } },
  );
  checkoutMs.add(res.timings.duration);
  if (
    check(
      res,
      { 'checkout 201 with gateway order': (r) => r.status === 201 && !!r.json('payment.gatewayOrderRef') },
      { step: 'checkout' },
    )
  )
    checkoutsOk.add(1);
  else console.error(`checkout ${res.status} ${res.body}`);
}
