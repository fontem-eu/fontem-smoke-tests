/**
 * Delete what earlier runs of this suite left behind on the shared
 * researcher account.
 *
 * Tests create investigations and Studio projects under one account and
 * mostly never delete them. By 2026-10-29 that account owned 7,499
 * investigations and 6,973 projects in testing (2,969 and 2,399 in
 * staging), about one more set per gate run, and every picker that lists
 * "your investigations" walked all of them: 15 pages of 500 and 2.8 MB
 * before the picker could open. M4-ORPHAN and M5 timed out on exactly that
 * wait, and only ever on the slower gate node.
 *
 * Narrow on purpose. An item goes only if this account created and owns
 * it, its name is one a test in this suite gives (a name family plus the
 * run's millisecond timestamp), and it is older than OLDER_THAN_MS, so a
 * suite still running is never touched. Anything a person named by hand
 * stays.
 *
 * Run from global-setup on every suite start, bounded in time so a large
 * backlog is worked off over a few runs rather than holding up one:
 *
 *     node sweep-leftovers.js            # against BASE_URL, no time bound
 */
import https from 'node:https'
import http from 'node:http'

/** A suite takes up to an hour on the slow node; three leave a margin. */
export const OLDER_THAN_MS = 3 * 60 * 60 * 1000

/** The names tests give, with the run's Date.now() after them. */
export const TEST_INVESTIGATION = /^(Smoke Inv|PermUI [a-z]|probe|M5 Viz|M4 Cascade|M4 Orphan) \d{12,}$/
export const TEST_PROJECT =
  /^((probe2?|Hungary corruption|Rape vs migration|OverrideShare|Live) \d{12,}|Shared [a-z] \d{12,}|E2E studio-ai \d{12,} .+|Untitled project)$/

const PAGES = [
  { kind: 'investigation', list: '/capi/investigations', limit: 500, name: TEST_INVESTIGATION,
    del: (id) => `/capi/investigations/${id}?content=cascade`,
    owned: (row, me) => row.created_by === me && row.membership?.role === 'owner' },
  { kind: 'project', list: '/capi/studio/projects', limit: 200, name: TEST_PROJECT,
    del: (id) => `/capi/studio/projects/${id}`,
    owned: (row, me) => row.created_by === me },
]

function call(origin, token, method, path) {
  const u = new URL(path, origin)
  const client = u.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = client.request({
      method, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: { Authorization: `Bearer ${token}` },
      // Internal environments use the private void42 CA.
      ...(u.protocol === 'https:' && /\.void42\.internal$/.test(u.hostname) ? { rejectUnauthorized: false } : {}),
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8')
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

/** One request, waiting out the rate limiter (nginx answers 429). */
async function politely(origin, token, method, path) {
  for (let attempt = 1; ; attempt += 1) {
    const res = await call(origin, token, method, path)
    if (res.status !== 429 || attempt === 8) return res
    await new Promise((r) => { setTimeout(r, Math.min(1000 * attempt, 5000)) })
  }
}

async function leftovers(origin, token, page, me, cutoff) {
  const out = []
  let before = ''
  for (;;) {
    const q = `?limit=${page.limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`
    const res = await politely(origin, token, 'GET', page.list + q)
    if (res.status !== 200) throw new Error(`GET ${page.list}: HTTP ${res.status}`)
    const rows = res.body || []
    for (const row of rows) {
      if (page.name.test(row.name || '') && page.owned(row, me) && Date.parse(row.created_at) < cutoff) {
        out.push(row.id)
      }
    }
    if (rows.length < page.limit) return out
    const last = rows[rows.length - 1]
    before = `${last.updated_at}|${last.id}`
  }
}

/**
 * Delete this account's test leftovers; returns what was found and removed.
 * `deadline` (epoch ms) stops starting new deletions once passed.
 */
export async function sweepLeftovers({ origin, token, me, deadline = Infinity, now = Date.now() }) {
  const report = {}
  for (const page of PAGES) {
    const ids = await leftovers(origin, token, page, me, now - OLDER_THAN_MS)
    let deleted = 0
    // A few at a time: well under the API's rate limit, fast enough to clear
    // a backlog of thousands in minutes.
    const queue = [...ids]
    const worker = async () => {
      while (queue.length && Date.now() < deadline) {
        const id = queue.shift()
        const res = await politely(origin, token, 'DELETE', page.del(id))
        if (res.status === 204 || res.status === 404) deleted += 1
        else throw new Error(`DELETE ${page.kind} ${id}: HTTP ${res.status}`)
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    report[page.kind] = { found: ids.length, deleted }
  }
  return report
}

// `node sweep-leftovers.js`: log in like global-setup and sweep with no time
// bound, for working off a backlog by hand.
if (import.meta.url === `file://${process.argv[1]}`) {
  const origin = process.env.BASE_URL || 'https://fontem.testing.void42.internal'
  const email = process.env.TEST_EMAIL || 'researcher@fontem.eu'
  const password = process.env.TEST_PASSWORD || 'TestPass123!'
  const u = new URL('/capi/auth/login', origin)
  const login = await new Promise((resolve, reject) => {
    const data = JSON.stringify({ email, password })
    const req = https.request({
      method: 'POST', hostname: u.hostname, path: u.pathname,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      ...(/\.void42\.internal$/.test(u.hostname) ? { rejectUnauthorized: false } : {}),
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') }))
    })
    req.on('error', reject)
    req.end(data)
  })
  if (login.status !== 200) throw new Error(`login: HTTP ${login.status}`)
  const report = await sweepLeftovers({ origin, token: login.body.access_token, me: login.body.user.id })
  console.log(`[sweep] ${origin}: ${JSON.stringify(report)}`)
}
