// The suite starts with a story any visitor can read: the one there is, or
// one it makes, published before it is opened to visitors. Run against a
// stand-in for the story endpoints that keeps their rules.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { ensurePublishedStory, TITLE } from '../published-story.js'

async function serve(stories, firstSavePublishes) {
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null
    const url = new URL(req.url, 'http://x')
    const signedIn = req.headers.authorization === 'Bearer tok'
    const send = (status, value) => { res.statusCode = status; res.end(JSON.stringify(value)) }
    const path = url.pathname.replace('/capi/data-stories', '')
    if (req.method === 'GET' && path === '') {
      const seen = signedIn ? ['public_open', 'public_auth'] : ['public_open']
      return send(200, stories.filter((s) => seen.includes(s.visibility)))
    }
    if (!signedIn) return send(401, {})
    if (req.method === 'POST' && path === '') {
      stories.push({ id: 'new', title: body.title, visibility: 'private', draft: null, text: null, head_revision: 'r0' })
      return send(201, { id: 'new' })
    }
    const story = stories.find((s) => s.id === path.split('/')[1])
    if (req.method === 'GET') return send(200, story)
    if (path.endsWith('/content')) {
      if (body.base_revision !== story.head_revision) return send(409, {})
      story.draft = body.tiptap
      if (firstSavePublishes) story.text = story.draft
      return send(200, {})
    }
    if (path.endsWith('/reviews')) {
      return story.text === story.draft ? send(400, { code: 'review_draft_unchanged' }) : send(201, { id: 'rev' })
    }
    if (path.endsWith('/reviews/rev/publish')) { story.text = story.draft; return send(200, {}) }
    if (req.method === 'PUT') { Object.assign(story, body); return send(200, story) }
    return send(404, {})
  })
  await new Promise((r) => { server.listen(0, '127.0.0.1', r) })
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }
}

async function ensured(stories, { firstSavePublishes = true } = {}) {
  const s = await serve(stories, firstSavePublishes)
  try { return await ensurePublishedStory({ origin: s.origin, token: 'tok' }) } finally { s.close() }
}

test('a public story that is there is used as it is', async () => {
  const stories = [{ id: 'old', visibility: 'public_open' }]
  assert.deepEqual(await ensured(stories), { id: 'old', created: false })
  assert.equal(stories.length, 1)
})

for (const firstSavePublishes of [true, false]) {
  test(`without one, a story is written, published and opened to visitors (first save publishes: ${firstSavePublishes})`, async () => {
    // A members-only story is not one a visitor can read.
    const stories = [{ id: 'members', visibility: 'public_auth' }]
    assert.deepEqual(await ensured(stories, { firstSavePublishes }), { id: 'new', created: true })
    const made = stories.find((s) => s.id === 'new')
    assert.equal(made.title, TITLE)
    assert.equal(made.visibility, 'public_open')
    assert.ok(made.text, 'its text is published, not only drafted')
  })
}
