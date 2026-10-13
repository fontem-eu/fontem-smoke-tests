// Dargle load test: 100 concurrent users of three kinds against one
// environment (staging by default). See load/README.md.
//
//   PROFILE=smoke   1 of each kind for a minute, to check the script
//   PROFILE=steady  80 lurkers, 15 social, 5 explorers for 15 minutes
//   PROFILE=spike   the same 100 arriving within 20 s (a post going viral),
//                   then a surge to 200 for 5 minutes, then back down
//
// Chaos (pod kills) runs beside a steady test from load/chaos.sh.
import { lurker } from './lib/lurker.js'
import { social } from './lib/social.js'
import { explorer } from './lib/explorer.js'
import http from 'k6/http'
import { BASE } from './lib/config.js'

const PROFILE = __ENV.PROFILE || 'smoke'

function shape(peak) {
  if (PROFILE === 'smoke') return [{ duration: '5s', target: 1 }, { duration: '2m', target: 1 }]
  if (PROFILE === 'steady') {
    return [{ duration: '2m', target: peak }, { duration: '15m', target: peak }, { duration: '1m', target: 0 }]
  }
  // spike
  return [
    { duration: '20s', target: peak },
    { duration: '8m', target: peak },
    { duration: '30s', target: peak * 2 },
    { duration: '5m', target: peak * 2 },
    { duration: '1m', target: 0 },
  ]
}

const scenario = (exec, peak) => ({
  executor: 'ramping-vus', exec, startVUs: 0, stages: shape(peak), gracefulRampDown: '30s',
})

export const options = {
  scenarios: {
    lurkers: scenario('lurkerFlow', 80),
    social: scenario('socialFlow', 15),
    explorers: scenario('explorerFlow', 5),
  },
  // What "the platform holds" means, per kind of user. A threshold that
  // fails marks the run red; the numbers are in the summary either way.
  thresholds: {
    'http_req_failed{scenario:lurkers}': ['rate<0.01'],
    'page_time{scenario:lurkers}': ['p(95)<3000'],
    'http_req_failed{scenario:social}': ['rate<0.02'],
    'moderation_wait_time': ['p(95)<15000'],
    'http_req_failed{scenario:explorers}': ['rate<0.05'],
    'assistant_turn_time': ['p(95)<60000'],
    server_errors: ['count<50'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  insecureSkipTLSVerify: true,
  discardResponseBodies: false,
}

// Once, before the users arrive: ids only the target can give.
export function setup() {
  const get = (path) => {
    const r = http.get(BASE + path, { tags: { name: 'setup' } })
    return r.status === 200 ? r.json() : null
  }
  const stories = get('/capi/data-stories?scope=public&limit=50') || []
  const datasets = get('/api/atlas/datasets') || []
  const list = (x) => (Array.isArray(x) ? x : (x.items || x.reports || x.datasets || []))
  return {
    stories: list(stories).map((s) => s.id).filter(Boolean),
    datasets: list(datasets).map((d) => d.code || d.dataset_code || d.id).filter(Boolean),
  }
}

export const lurkerFlow = lurker
export const socialFlow = social
export const explorerFlow = explorer

export function handleSummary(data) {
  const out = `${__ENV.OUT_DIR || '.'}/summary-${PROFILE}.json`
  return { [out]: JSON.stringify(data, null, 1), stdout: '' }
}
