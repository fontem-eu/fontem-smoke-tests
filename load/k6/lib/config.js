// Shared settings for the load test. Everything that differs per run comes
// from the environment, so one script drives every profile (see README).
import { SharedArray } from 'k6/data'

export const BASE = __ENV.BASE_URL || 'https://fontem.staging.void42.internal'
export const PASSWORD = __ENV.LOADTEST_PASSWORD || 'LoadTest-2026!'

// Pointed at a web pod from inside the cluster (BASE_URL=http://fontem-web...),
// the requests still need the public host name, and each simulated visitor
// needs an address of their own: nginx and community-api key their per-IP
// limits on X-Forwarded-For, and one load generator would otherwise be one
// visitor capped at 10 requests a second. The addresses come from
// 198.18.0.0/15, the range set aside for benchmarking, so no real visitor's
// address appears in the logs (and the geo endpoints answer "unknown").
export const HOST = __ENV.HOST_HEADER || ''
export const SPOOF_XFF = __ENV.SPOOF_XFF === '1'

// Real ids gathered from the target by data/gather_ids.py.
const IDS_FILE = __ENV.IDS_FILE || 'ids-staging.json'
const IDS = new SharedArray('ids', () => [JSON.parse(open(`../../data/${IDS_FILE}`))])
export const ids = IDS[0]

export const SOCIAL_ACCOUNTS = Array.from({ length: 30 }, (_, i) =>
  `loadtest-social-${String(i + 1).padStart(2, '0')}@example.com`)
export const EXPLORER_ACCOUNTS = Array.from({ length: 10 }, (_, i) =>
  `loadtest-explorer-${String(i + 1).padStart(2, '0')}@example.com`)

export const pick = (arr) => arr[Math.floor(Math.random() * arr.length)] // NOSONAR: load-test choices, not security
export const chance = (p) => Math.random() < p // NOSONAR: load-test choices, not security
// Seconds to wait between two actions of one user: `base` ± 40%, so users
// drift apart instead of clicking in lockstep.
export const think = (base) => base * (0.6 + Math.random() * 0.8) // NOSONAR: load-test choices, not security

export const LANGS = ['en', 'en', 'en', 'pt', 'es', 'fr', 'de', 'it', 'pl']
