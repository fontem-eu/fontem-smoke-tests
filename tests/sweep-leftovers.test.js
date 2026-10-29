// The sweep deletes only this account's own, old, test-named leftovers,
// across every page of the list. Run against a stand-in for the two list
// endpoints, so what is asked of the real API is what is checked here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { sweepLeftovers, TEST_INVESTIGATION, TEST_PROJECT, OLDER_THAN_MS } from '../sweep-leftovers.js'

const ME = 'me'
const NOW = Date.parse('2026-10-29T12:00:00Z')
const OLD = new Date(NOW - OLDER_THAN_MS - 60_000).toISOString()
const FRESH = new Date(NOW - 60_000).toISOString()

function inv(id, name, { by = ME, role = 'owner', at = OLD } = {}) {
  return { id, name, created_by: by, created_at: at, updated_at: at, membership: { role } }
}

async function serve(investigations, projects) {
  const deleted = []
  const pageOf = (rows, url) => {
    const limit = Number(url.searchParams.get('limit'))
    const before = url.searchParams.get('before')
    const start = before ? rows.findIndex((r) => `${r.updated_at}|${r.id}` === before) + 1 : 0
    return rows.slice(start, start + limit)
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (req.method === 'GET' && url.pathname === '/capi/investigations') return res.end(JSON.stringify(pageOf(investigations, url)))
    if (req.method === 'GET' && url.pathname === '/capi/studio/projects') return res.end(JSON.stringify(pageOf(projects, url)))
    if (req.method === 'DELETE') { deleted.push(url.pathname + url.search); res.statusCode = 204; return res.end() }
    res.statusCode = 404; return res.end()
  })
  await new Promise((r) => server.listen(0, r))
  return { origin: `http://127.0.0.1:${server.address().port}`, deleted, close: () => server.close() }
}

test('only owned, old, test-named items go, from every page', async () => {
  const many = Array.from({ length: 600 }, (_, i) => inv(`p${i}`, `PermUI a ${1789000000000 + i}`))
  const investigations = [
    ...many,
    inv('mine-by-hand', 'Hungary procurement 2024'),
    inv('fresh', 'M5 Viz 1789746120094', { at: FRESH }),
    inv('someone-elses', 'probe 1789746120094', { by: 'other' }),
    inv('only-a-member', 'Smoke Inv 1789746120094', { role: 'viewer' }),
  ]
  const projects = [
    { id: 'u', name: 'Untitled project', created_by: ME, created_at: OLD, updated_at: OLD },
    { id: 'study', name: 'EU spending in Russian companies', created_by: ME, created_at: OLD, updated_at: OLD },
  ]
  const s = await serve(investigations, projects)
  try {
    const report = await sweepLeftovers({ origin: s.origin, token: 't', me: ME, now: NOW })
    assert.deepEqual(report, { investigation: { found: 600, deleted: 600 }, project: { found: 1, deleted: 1 } })
    assert.ok(s.deleted.every((p) => !/mine-by-hand|fresh|someone-elses|only-a-member|study/.test(p)))
    assert.ok(s.deleted.includes('/capi/investigations/p599?content=cascade'))
    assert.ok(s.deleted.includes('/capi/studio/projects/u'))
  } finally {
    s.close()
  }
})

test('a deadline stops new deletions', async () => {
  const s = await serve([inv('a', 'probe 1789000000001'), inv('b', 'probe 1789000000002')], [])
  try {
    const report = await sweepLeftovers({ origin: s.origin, token: 't', me: ME, now: NOW, deadline: 0 })
    assert.deepEqual(report.investigation, { found: 2, deleted: 0 })
  } finally {
    s.close()
  }
})

test('the patterns match the names the tests give and nothing a person would type', () => {
  for (const name of ['M5 Viz 1787879004204', 'PermUI f 1788450611816', 'Smoke Inv 1789746120094', 'probe 1791501284675']) {
    assert.ok(TEST_INVESTIGATION.test(name), name)
  }
  for (const name of ['probe2 1788081882415', 'Shared f 1788042888331', 'E2E studio-ai 1790441050852 entry', 'Untitled project']) {
    assert.ok(TEST_PROJECT.test(name), name)
  }
  for (const name of ['probe', 'M5 Viz', 'PermUI a', 'Provenance Check', 'probe of EU spending 2024', 'Untitled project 2']) {
    assert.ok(!TEST_INVESTIGATION.test(name) && !TEST_PROJECT.test(name), name)
  }
})
