// Spec §15 Performance: replenishment run for 4 stores × 5k SKUs < 2 min.
//
// One merchandiser starts a run (POST /admin/rpl/replenishment-runs) from the seeded warehouse for the 4 seeded stores.
// Each store has min 2 / max 6 norms on every one of the ~5,000 SKUs (20,000 store-SKU positions) and a stock spread
// that leaves roughly 3 in 7 positions at or below min, so the run evaluates every position, ranks, allocates the
// warehouse's free stock and stores some 8–9 thousand proposal lines with their reason trace. The run is synchronous:
// the request time is the run time.
//
//   k6 run perf/rpl-run.js                      (RUNS=3 sequential runs by default)
import http from 'k6/http';
import { check } from 'k6';
import { Trend } from 'k6/metrics';
import { API, headers } from './lib/common.js';

const fx = JSON.parse(open(__ENV.FIXTURE || './.data/fixture.json'));

const runMs = new Trend('rpl_run_ms', true);

export const options = {
  scenarios: {
    run: { executor: 'per-vu-iterations', vus: 1, iterations: Number(__ENV.RUNS || 3), maxDuration: '15m' },
  },
  thresholds: {
    // The §15 target: every run (max, not a percentile) under 2 minutes.
    rpl_run_ms: ['max<120000'],
    'checks{step:run}': ['rate==1'],
  },
};

export default function () {
  const res = http.post(
    `${API}/admin/rpl/replenishment-runs`,
    JSON.stringify({
      sourceLocationId: fx.warehouseId,
      locationIds: fx.storeIds,
      note: 'k6 perf run',
    }),
    { headers: headers(fx.tokens.merchandiser), tags: { name: 'rpl_run' }, timeout: '180s' },
  );
  runMs.add(res.timings.duration);
  const ok = check(
    res,
    { 'run proposed': (r) => r.status === 201 && r.json('status') === 'proposed' },
    { step: 'run' },
  );
  if (ok) {
    const lines = res.json('lines');
    console.log(
      `run ${res.json('runNo')}: ${Array.isArray(lines) ? lines.length : '?'} lines in ${Math.round(res.timings.duration)} ms`,
    );
  } else console.error(`run ${res.status} ${String(res.body).slice(0, 500)}`);
}
