/**
 * One public story, there before any test looks for it.
 *
 * FRONT-01 (the home page's front page) and I18N-PAGES-27 (a story's page)
 * need a story any visitor can read. The suite's own stories are private or
 * deleted by the test that made them, so both read whatever an earlier run
 * had left public. On 2026-12-21 the weekly sweep of test data
 * (community-api src/jobs/sweep_test_data.py) deleted the last of those and
 * every gate failed on the two.
 *
 * Created only when the public list is empty, as the account the suite signs
 * in as, so the sweep takes it with the rest and the next run makes another.
 */
import https from 'node:https'
import http from 'node:http'

export const TITLE = 'E2E: a published story'
const TEXT = 'The test suite keeps one public story here. Safe to delete: the next run writes another.'

function call(origin, token, method, path, body) {
  const u = new URL(path, origin)
  const client = u.protocol === 'https:' ? https : http
  const data = body === undefined ? null : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = client.request({
      method, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      },
      // Internal environments use the private void42 CA.
      ...(u.protocol === 'https:' && /\.void42\.internal$/.test(u.hostname) ? { rejectUnauthorized: false } : {}),
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8')
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const error = new Error(`${method} ${path}: HTTP ${res.statusCode} ${text.slice(0, 200)}`)
          try { error.code = JSON.parse(text).code } catch { /* not JSON: the message has it */ }
          reject(error)
          return
        }
        resolve(text ? JSON.parse(text) : null)
      })
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

/** The id of a public story: the newest there is, or one made now. */
export async function ensurePublishedStory({ origin, token }) {
  const api = (method, path, body) => call(origin, token, method, `/capi/data-stories${path}`, body)
  // Asked as a visitor: signed in, the list also has members-only stories.
  const listed = await call(origin, null, 'GET', '/capi/data-stories?scope=public&limit=1')
  const found = listed[0]
  if (found) return { id: found.id, created: false }

  const { id } = await api('POST', '', { title: TITLE, abstract: TEXT })
  const story = await api('GET', `/${id}`)
  await api('PUT', `/${id}/content`, {
    tiptap: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: TEXT }] }] },
    version: 2,
    base_revision: story.draft_revision || story.head_revision || null,
  })
  // Readers see the published text. A new story's first save is published as
  // it is; any later one moves when a review is.
  try {
    const review = await api('POST', `/${id}/reviews`, { kind: 'change' })
    await api('POST', `/${id}/reviews/${review.id}/publish`)
  } catch (err) {
    if (err.code !== 'review_draft_unchanged') throw err
  }
  await api('PUT', `/${id}`, { visibility: 'public_open' })
  return { id, created: true }
}
