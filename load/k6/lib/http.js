// One place for requests: names (so results group by endpoint, not by id),
// the expected-status rules and auth headers.
import http from 'k6/http'
import { check } from 'k6'
import { Counter, Trend } from 'k6/metrics'
import { BASE, PASSWORD } from './config.js'

export const serverErrors = new Counter('server_errors')        // 5xx and timeouts
export const throttled = new Counter('throttled')               // 429
export const pageTime = new Trend('page_time', true)            // a whole page view
export const turnTime = new Trend('assistant_turn_time', true)  // one assistant turn
export const checkTime = new Trend('moderation_wait_time', true) // post -> outcome

// 404 is a fair answer for some ids (an entity without contracts, a story
// gone private); 429 is the platform protecting itself and counted apart.
http.setResponseCallback(http.expectedStatuses({ min: 200, max: 399 }, 404, 409, 429))

// What a signed-out browser is told by the session probes: 401 is the answer
// it expects, not a failure.
export const ANONYMOUS_OK = http.expectedStatuses({ min: 200, max: 399 }, 401)

export function params(name, token, extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...(extra.headers || {}) }
  if (token) headers.Authorization = `Bearer ${token}`
  const out = { headers, tags: { name, ...(extra.tags || {}) }, timeout: extra.timeout || '60s' }
  if (extra.responseCallback) out.responseCallback = extra.responseCallback
  return out
}

export function record(res) {
  if (res.status === 0 || res.status >= 500) serverErrors.add(1, { name: res.request?.tags?.name || '?' })
  if (res.status === 429) throttled.add(1)
  return res
}

export function get(path, name, token, extra) {
  return record(http.get(BASE + path, params(name, token, extra)))
}

export function post(path, body, name, token, extra) {
  return record(http.post(BASE + path, JSON.stringify(body), params(name, token, extra)))
}

/** A page view: the requests the browser fires when the page opens, together. */
export function page(name, requests) {
  const started = Date.now()
  const responses = http.batch(requests.map(([path, rname, extra]) => ['GET', BASE + path, null, params(rname, null, extra)]))
  responses.forEach(record)
  pageTime.add(Date.now() - started, { page: name })
  check(responses, { [`${name}: no server error`]: (rs) => rs.every((r) => r.status > 0 && r.status < 500) })
  return responses
}

const tokens = {}
// Access tokens live 15 minutes; a browser refreshes them silently, a load
// test signs in again a little before they lapse.
const TOKEN_AGE_MS = 12 * 60 * 1000

/** A signed-in user's token, renewed before it expires. */
export function login(email) {
  const held = tokens[email]
  if (held && Date.now() - held.at < TOKEN_AGE_MS) return held.token
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = post('/capi/auth/login', { email, password: PASSWORD }, 'auth login')
    if (res.status === 200) {
      tokens[email] = { token: res.json('access_token'), at: Date.now() }
      return tokens[email].token
    }
  }
  throw new Error(`login failed for ${email}`)
}
