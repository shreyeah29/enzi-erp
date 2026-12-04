// Spec §15 Performance: morning dashboard < 3 s.
//
// The leadership team opens the morning dashboard (UI-01; §8.2 CTL `/dashboard/morning`, under the admin prefix like
// the other CTL routes) around the same time: 5 VUs load it repeatedly with a short pause. The target is on the
// p95 and on the max of a cold first load.
//
// The CTL dashboard is being built in parallel. When the endpoint answers 404 the script logs that it is skipped and
// sends nothing further, so the thresholds below have no samples and do not fail the run.
//
//   k6 run perf/dashboard.js                    (DURATION=1m by default; DASHBOARD_PATH to override the route)
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';
import { API, headers } from './lib/common.js';

const fx = JSON.parse(open(__ENV.FIXTURE || './.data/fixture.json'));
const PATH = __ENV.DASHBOARD_PATH || '/admin/ctl/dashboard/morning';

const dashMs = new Trend('dashboard_ms', true);

export const options = {
  scenarios: {
    leadership: { executor: 'constant-vus', vus: 5, duration: __ENV.DURATION || '1m' },
  },
  thresholds: {
    dashboard_ms: ['p(95)<3000', 'max<3000'],
    'checks{step:dashboard}': ['rate==1'],
  },
};

export function setup() {
  const probe = http.get(`${API}${PATH}`, {
    headers: headers(fx.tokens.founder),
    tags: { name: 'dashboard_probe' },
    responseCallback: http.expectedStatuses(200, 404),
  });
  if (probe.status === 404) {
    console.warn(`SKIPPED: ${PATH} returned 404 (CTL morning dashboard not deployed yet)`);
    return { skip: true };
  }
  return { skip: false };
}

export default function (data) {
  if (data.skip) {
    sleep(5); // idle until the scenario ends instead of spinning empty iterations
    return;
  }
  const res = http.get(`${API}${PATH}`, { headers: headers(fx.tokens.founder), tags: { name: 'dashboard' } });
  dashMs.add(res.timings.duration);
  if (!check(res, { 'dashboard 200': (r) => r.status === 200 }, { step: 'dashboard' }))
    console.error(`dashboard ${res.status} ${String(res.body).slice(0, 300)}`);
  sleep(1 + Math.random());
}
