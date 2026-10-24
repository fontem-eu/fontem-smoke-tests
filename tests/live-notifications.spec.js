/**
 * Live updates, unseen marks and the bell, end to end
 * (fontem-community-api #333, fontem-web #684):
 *
 *   LIVE-01 — a co-editor's new query appears in the researcher's open
 *             project without a reload, with an unseen dot; opening it
 *             clears the dot, and the clearing outlives a reload (it is
 *             stored, not just remembered by the tab).
 *   LIVE-02 — an open query editor with nothing unsaved takes a co-editor's
 *             change in place and says so.
 *   LIVE-03 — an open story takes a new title made elsewhere, in place.
 *   NOTIF-01 — a comment on a discussion the researcher started rings the
 *              bell while the page is open; the item opens the post, and
 *              the notification is read.
 *   NOTIF-02 — a new discussion on the researcher's story reaches their bell.
 *
 * The co-editor is the permissions suite's `contrib` persona: an account
 * of its own, so its changes are somebody else's and not an echo. Every
 * project, story, thread and post made here is deleted at the end.
 */
import { test, expect, bootstrapToken } from './baseTest.js'

const RUN = String(Date.now())
const PW = process.env.PERSONA_PASSWORD || 'TestPass123!'
const PARTNER = 'permui-contrib@example.com'
// A Kohesio project on the shared graph, as in discussions.spec.js.
const GRANT = 'Q7447902'
const LIVE = 20_000
const CHECKED = 60_000

async function login(request, email) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const reg = await request.post('/capi/auth/register', { data: { email, password: PW, name: email } })
    if (reg.ok() || reg.status() === 409) break
    if (reg.status() !== 429) throw new Error(`register ${email}: HTTP ${reg.status()}`)
    await new Promise((r) => { setTimeout(r, Math.min(2000 * attempt, 6000)) })
  }
  let res
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    res = await request.post('/capi/auth/login', { data: { email, password: PW } })
    if (res.ok() || res.status() !== 429) break
    await new Promise((r) => { setTimeout(r, Math.min(2000 * attempt, 6000)) })
  }
  expect(res.ok(), `login ${email}: HTTP ${res.status()}`).toBeTruthy()
  return (await res.json()).access_token
}

async function api(request, token, method, path, data) {
  const opts = { headers: { Authorization: `Bearer ${token}` } }
  if (data !== undefined) opts.data = data
  const r = await request[method.toLowerCase()](`/capi${path}`, opts)
  return { status: r.status(), body: await r.json().catch(() => null) }
}

/** Poll a post until the moderation worker has read it. */
async function settled(request, token, postId) {
  let post
  await expect.poll(async () => {
    post = (await api(request, token, 'GET', `/discussions/posts/${postId}`)).body
    return post?.status
  }, { timeout: CHECKED, intervals: [1000, 2000] }).not.toBe('pending')
  return post
}

/** Go to a page and wait until its live stream is open. */
async function openLive(page, path) {
  const stream = page.waitForResponse((r) => r.url().includes('/capi/live') && !r.url().includes('/live/')
    && r.status() === 200, { timeout: LIVE })
  await page.goto(path)
  await stream
}

test.describe('Live updates and the bell', () => {
  test.describe.configure({ mode: 'serial' })
  test.setTimeout(180_000)

  const made = { project: null, query: null, stories: [], posts: [], partnerPosts: [] }
  let owner
  let partner

  test.beforeAll(async ({ request }) => {
    owner = await bootstrapToken()
    partner = await login(request, PARTNER)
  })

  test.afterAll(async ({ request }) => {
    const me = await bootstrapToken()
    for (const id of made.partnerPosts) await api(request, partner, 'DELETE', `/discussions/posts/${id}`)
    for (const id of made.posts) await api(request, me, 'DELETE', `/discussions/posts/${id}`)
    for (const id of made.stories) await api(request, me, 'DELETE', `/data-stories/${id}`)
    if (made.project) await api(request, me, 'DELETE', `/studio/projects/${made.project}`)
  })

  test('LIVE-01: a co-editor’s query appears live, marked, and the mark clears for good', async ({ page, request }) => {
    const project = await api(request, owner, 'POST', '/studio/projects', { name: `Live ${RUN}` })
    expect(project.status, JSON.stringify(project.body)).toBe(201)
    made.project = project.body.id
    const share = await api(request, owner, 'POST', `/studio/projects/${made.project}/access`,
      { email: PARTNER, level: 'editor' })
    expect(share.status, JSON.stringify(share.body)).toBe(201)

    await openLive(page, `/studio/p/${made.project}`)
    await expect(page.getByTestId('studio-project-view')).toBeVisible({ timeout: LIVE })

    const name = `Live query ${RUN}`
    const q = await api(request, partner, 'POST', `/studio/projects/${made.project}/queries`,
      { name, lang: 'cypher', query: 'RETURN 1 AS live' })
    expect(q.status, JSON.stringify(q.body)).toBe(201)
    made.query = q.body.id

    const row = page.getByTestId('project-query').filter({ hasText: name })
    await expect(row, 'the new query reached the open page without a reload').toBeVisible({ timeout: LIVE })
    await expect(row.getByTestId('unseen-dot')).toBeVisible()

    await row.click()
    await expect(page.getByTestId('studio-query-view')).toBeVisible({ timeout: LIVE })
    await page.goto(`/studio/p/${made.project}`)
    const again = page.getByTestId('project-query').filter({ hasText: name })
    await expect(again).toBeVisible({ timeout: LIVE })
    await expect(again.getByTestId('unseen-dot')).toHaveCount(0)
    await page.reload()
    await expect(page.getByTestId('project-query').filter({ hasText: name })).toBeVisible({ timeout: LIVE })
    await expect(page.getByTestId('project-query').filter({ hasText: name }).getByTestId('unseen-dot'))
      .toHaveCount(0)
  })

  test('LIVE-02: an open query editor takes a co-editor’s change in place', async ({ page, request }) => {
    test.skip(!made.query, 'LIVE-01 made no query')
    await openLive(page, `/studio/p/${made.project}/q/${made.query}`)
    const editor = page.locator('[data-testid="query-editor"] .cm-content')
    await expect(editor).toContainText('RETURN 1 AS live', { timeout: LIVE })

    const put = await api(request, partner, 'PUT', `/studio/projects/${made.project}/queries/${made.query}`,
      { query: 'RETURN 2 AS changed_elsewhere' })
    expect(put.status, JSON.stringify(put.body)).toBe(200)

    await expect(editor).toContainText('changed_elsewhere', { timeout: LIVE })
    await expect(page.getByTestId('query-updated')).toBeVisible()
    await expect(page.getByTestId('query-conflict')).toHaveCount(0)
  })

  test('LIVE-03: an open story takes a new title made elsewhere', async ({ page, request }) => {
    const story = await api(request, owner, 'POST', '/data-stories', { title: `Live story ${RUN}`, abstract: '' })
    expect(story.status, JSON.stringify(story.body)).toBe(201)
    made.stories.push(story.body.id)

    await openLive(page, `/stories/${story.body.id}`)
    await expect(page.getByTestId('story-title')).toHaveText(`Live story ${RUN}`, { timeout: LIVE })

    // The same account, but not this tab: news to the page all the same.
    const put = await api(request, owner, 'PUT', `/data-stories/${story.body.id}`,
      { title: `Live story, retitled ${RUN}` })
    expect(put.status, JSON.stringify(put.body)).toBe(200)

    await expect(page.getByTestId('story-title')).toHaveText(`Live story, retitled ${RUN}`, { timeout: LIVE })
    await expect(page.getByTestId('story-live-note')).toBeVisible()
  })

  test('NOTIF-01: a comment on the researcher’s discussion rings the bell and opens the post', async ({ page, request }) => {
    const title = `Live bell ${RUN}`
    const thread = await api(request, owner, 'POST', '/discussions',
      { entity_type: 'grant', entity_id: GRANT, title, body: 'Does the bell ring? (e2e)' })
    expect(thread.status, JSON.stringify(thread.body)).toBe(201)
    const opening = thread.body.posts.find((p) => p.is_opening)
    made.posts.push(opening.id)
    expect((await settled(request, owner, opening.id)).status).toBe('published')

    await openLive(page, '/')
    const bell = page.getByTestId('notifications-bell')
    await expect(bell).toBeVisible({ timeout: LIVE })
    const before = Number(await page.getByTestId('notifications-unread').textContent({ timeout: 2000 })
      .catch(() => '0')) || 0

    const reply = await api(request, partner, 'POST', `/discussions/${thread.body.id}/posts`,
      { body: `A reply for the bell (e2e ${RUN})` })
    expect(reply.status, JSON.stringify(reply.body)).toBe(201)
    made.partnerPosts.push(reply.body.id)
    expect((await settled(request, partner, reply.body.id)).status).toBe('published')

    // Rung on the open page, by the live stream: no reload.
    await expect.poll(async () => Number(await page.getByTestId('notifications-unread')
      .textContent().catch(() => '0')) || 0, { timeout: LIVE }).toBeGreaterThan(before)

    await bell.click()
    const menu = page.getByTestId('notifications-menu')
    const item = menu.locator('[data-testid^="notification-"]').filter({ hasText: title }).first()
    await expect(item).toContainText(/commented in your discussion/i)
    await item.click()
    await expect(page).toHaveURL(new RegExp(`/discussions/${thread.body.id}#post-${reply.body.id}$`))
    await expect(page.locator(`#post-${reply.body.id}`)).toBeVisible({ timeout: LIVE })

    const mine = (await api(request, owner, 'GET', '/notifications?limit=50')).body
    const n = mine.items.find((x) => x.post_id === reply.body.id)
    expect(n?.reason).toBe('your_discussion')
    expect(n?.read).toBe(true)
  })

  test('NOTIF-02: a new discussion on the researcher’s story reaches their bell', async ({ request }) => {
    const story = await api(request, owner, 'POST', '/data-stories', { title: `Bell story ${RUN}`, abstract: '' })
    expect(story.status).toBe(201)
    made.stories.push(story.body.id)
    const open = await api(request, owner, 'PUT', `/data-stories/${story.body.id}`, { visibility: 'public_auth' })
    expect(open.status, JSON.stringify(open.body)).toBe(200)

    const thread = await api(request, partner, 'POST', '/discussions', {
      entity_type: 'story', entity_id: story.body.id,
      title: `On your story ${RUN}`, body: 'A question about the sources (e2e).',
    })
    expect(thread.status, JSON.stringify(thread.body)).toBe(201)
    const opening = thread.body.posts.find((p) => p.is_opening)
    made.partnerPosts.push(opening.id)
    expect((await settled(request, partner, opening.id)).status).toBe('published')

    await expect.poll(async () => {
      const mine = (await api(request, owner, 'GET', '/notifications?limit=50')).body
      return mine?.items?.find((x) => x.discussion_id === thread.body.id)?.reason
    }, { timeout: LIVE, intervals: [500, 1000] }).toBe('story_discussion')
  })
})
