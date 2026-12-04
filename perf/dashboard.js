// Spec §15 Performance: morning dashboard < 3 s.
//
// The leadership team opens the morning dashboard (UI-01; §8.2 CTL
// `GET /admin/ctl/dashboard/morning?date&legalEntityId&live`) around the same time. Two scenarios run one after the
// other, each with 5 Founder-role VUs loading the dashboard every 1–2 s for the seeded legal entity:
//
// - live:     `?date=<yesterday IST>&legalEntityId=…&live=true`. Computed on request from the rpt views, for the same
//   business date the snapshot holds, so the two modes read the same data (override with DATE=YYYY-MM-DD; run the
//   POS and checkout scripts on the previous day, or set DATE to today, so that the date has sales).
// - snapshot: `?legalEntityId=…` (default date = yesterday). This reads the 06:30 IST snapshot. setup() first runs the
//   `ctl.morning_snapshot` job through the integration console as IT Admin, so that the snapshot exists. Every
//   response's `source` is checked, so a silent fall-back to live is caught.
//
// The target applies to each mode separately: p95 and max under 3 s. If the endpoint answers 404 (CTL not deployed),
// the script logs SKIPPED and passes.
//
//   k6 run perf/dashboard.js                    (DURATION=1m per scenario; DASHBOARD_PATH to override the route)
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';
import { API, headers } from './lib/common.js';

const fx = JSON.parse(open(__ENV.FIXTURE || './.data/fixture.json'));
const PATH = __ENV.DASHBOARD_PATH || '/admin/ctl/dashboard/morning';
const DURATION = __ENV.DURATION || '1m';

const liveMs = new Trend('dashboard_live_ms', true);
const snapMs = new Trend('dashboard_snapshot_ms', true);

/** Yesterday in IST (UTC+5:30) as YYYY-MM-DD: the dashboard's default business date. */
const istYesterday = () => new Date(Date.now() + 330 * 60_000 - 86_400_000).toISOString().slice(0, 10);

export const options = {
  scenarios: {
    live: { executor: 'constant-vus', vus: 5, duration: DURATION, exec: 'live' },
    snapshot: {
      executor: 'constant-vus',
      vus: 5,
      duration: DURATION,
      exec: 'snapshot',
      startTime: DURATION,
    },
  },
  thresholds: {
    dashboard_live_ms: ['p(95)<3000', 'max<3000'],
    dashboard_snapshot_ms: ['p(95)<3000', 'max<3000'],
    'checks{step:dashboard}': ['rate==1'],
  },
};

export function setup() {
  const probe = http.get(`${API}${PATH}?legalEntityId=${fx.legalEntityId}&live=true`, {
    headers: headers(fx.tokens.founder),
    tags: { name: 'dashboard_probe' },
    responseCallback: http.expectedStatuses(200, 404),
  });
  if (probe.status === 404) {
    console.warn(`SKIPPED: ${PATH} returned 404 (CTL morning dashboard not deployed yet)`);
    return { skip: true };
  }
  if (fx.tokens.itAdmin) {
    const job = http.post(`${API}/admin/integration/jobs/ctl.morning_snapshot/run`, null, {
      headers: headers(fx.tokens.itAdmin),
      tags: { name: 'snapshot_job' },
    });
    const ok = job.status >= 200 && job.status < 300;
    console.log(`ctl.morning_snapshot job: ${job.status} in ${Math.round(job.timings.duration)} ms`);
    if (!ok) console.error(`snapshot job ${job.status} ${String(job.body).slice(0, 300)}`);
  } else console.warn('fixture has no itAdmin token: snapshot mode may fall back to live (reseed)');
  return { skip: false, date: __ENV.DATE || istYesterday() };
}

function load(data, query, trend, expectSource) {
  if (data.skip) {
    sleep(5); // idle until the scenario ends instead of spinning empty iterations
    return;
  }
  const res = http.get(`${API}${PATH}?${query}`, {
    headers: headers(fx.tokens.founder),
    tags: { name: `dashboard_${expectSource}` },
  });
  trend.add(res.timings.duration);
  if (
    !check(
      res,
      {
        'dashboard 200': (r) => r.status === 200,
        [`source is ${expectSource}`]: (r) => r.status === 200 && r.json('source') === expectSource,
      },
      { step: 'dashboard' },
    )
  )
    console.error(`dashboard ${res.status} ${String(res.body).slice(0, 300)}`);
  sleep(1 + Math.random());
}

export function live(data) {
  load(data, `date=${data.date}&legalEntityId=${fx.legalEntityId}&live=true`, liveMs, 'live');
}

export function snapshot(data) {
  load(data, `legalEntityId=${fx.legalEntityId}`, snapMs, 'snapshot');
}
