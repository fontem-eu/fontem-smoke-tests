// Dargle load test: 100 concurrent users of three kinds against one
// environment (staging by default). See load/README.md.
//
//   PROFILE=smoke   1 of each kind for a minute, to check the script
//   PROFILE=steady  80 lurkers, 15 social, 5 explorers for 15 minutes
//   PROFILE=spike   the same 100 arriving within 20 s (a post going viral),
//                   then a surge to 200 for 5 minutes, then back down
//   PROFILE=capacity lurkers only, in steps (50, 100, 200, 300, 400, 600,
//                   800, 1000; 3 minutes each, CAP= stops lower) to find how
//                   many readers it holds. Signs in nowhere and writes
//                   nothing, which is what makes it safe against production.
//
// Chaos (pod kills) runs beside a steady test from load/chaos.sh.
import { lurker } from './lib/lurker.js'
import { social } from './lib/social.js'
import { explorer } from './lib/explorer.js'
import http from 'k6/http'
import { BASE } from './lib/config.js'
import { params } from './lib/http.js'

const PROFILE = __ENV.PROFILE || 'smoke'

const CAP = Number(__ENV.CAP || 1000)
const STEPS = (__ENV.STEPS ? __ENV.STEPS.split(',').map(Number) : [50, 100, 200, 300, 400, 600, 800, 1000])
  .filter((n) => n <= CAP)
const HOLD = __ENV.HOLD || '3m'

function shape(peak) {
  if (PROFILE === 'smoke') return [{ duration: '5s', target: 1 }, { duration: '2m', target: 1 }]
  if (PROFILE === 'capacity') {
    return [...STEPS.flatMap((n) => [{ duration: '1m', target: n }, { duration: HOLD, target: n }]),
      { duration: '1m', target: 0 }]
  }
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

// The capacity run is readers only, and it stops itself once a fifth of
// requests fail rather than keep pushing on a platform that has given out.
const CAPACITY = {
  scenarios: { lurkers: scenario('lurkerFlow', 0) },
  thresholds: {
    'http_req_failed{scenario:lurkers}': [{ threshold: 'rate<0.2', abortOnFail: true, delayAbortEval: '1m' }],
    'page_time{scenario:lurkers}': ['p(95)<3000'],
  },
}

export const options = PROFILE === 'capacity' ? {
  ...CAPACITY,
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  insecureSkipTLSVerify: true,
  // Readers only look; the script reads a handful of answers (keepBody).
  // Holding every body (an Atlas availability list runs to tens of MB)
  // OOM-killed the generator at 50 readers.
  discardResponseBodies: true,
} : {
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
  const fetch = (path) => http.get(BASE + path, params('setup', null, { timeout: '120s', keepBody: true }))
  const get = (path) => {
    const r = fetch(path)
    return r.status === 200 ? r.json() : null
  }
  const stories = get('/capi/data-stories?scope=public&limit=50') || []
  const datasets = get('/api/atlas/datasets') || []
  const list = (x) => (Array.isArray(x) ? x : (x.items || x.reports || x.datasets || []))
  // The scripts and styles index.html names: what a first visit downloads.
  let shellAssets = []
  if (__ENV.SHELL_ASSETS === '1') {
    const html = fetch('/').body || ''
    shellAssets = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]))]
  }
  return {
    stories: list(stories).map((s) => s.id).filter(Boolean),
    datasets: list(datasets)
      .map((d) => ({ code: d.code || d.dataset_code || d.id, levels: d.nuts_levels || [] }))
      .filter((d) => d.code),
    shellAssets,
  }
}

export const lurkerFlow = lurker
export const socialFlow = social
export const explorerFlow = explorer

export function handleSummary(data) {
  const out = `${__ENV.OUT_DIR || '.'}/summary-${PROFILE}.json`
  return { [out]: JSON.stringify(data, null, 1), stdout: '' }
}
