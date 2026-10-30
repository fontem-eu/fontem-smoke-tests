/**
 * Discussions, end to end — on a grant page, with the moderation worker
 * running against the scripted moderator (testing and staging point it at
 * /mock-llm/moderation, which answers whatever verdict a post asks for with
 * E2E-MODERATE:<verdict>; anything else is ok).
 *
 *   DISC-01 — anonymous readers see the grant, its discussions, and are asked
 *             to sign in to take part; the scripted moderator is not public.
 *   DISC-02 — the researcher starts a discussion in the UI, watches it being
 *             checked and published, opens it and comments.
 *   DISC-03 — another reader gives it a voice and takes it back; the author
 *             cannot voice their own; a third reader reports a post.
 *   DISC-04 — a post the check is unsure about is held: its author sees it,
 *             nobody else does, and the author can remove it.
 *   DISC-05 — a blocked post tells its author why and pauses them.
 *   DISC-06 — a photo on a post waits for a moderator: its author sees it
 *             marked as waiting, nobody else sees it.
 *   DISC-07 — starting a discussion follows it, and the author's list counts
 *             what others posted since they last looked.
 *
 * DISC-05 has two honest branches. A block starts a cooldown that lengthens
 * over a week (15 min, 2 h, 24 h) and no e2e account can be a moderator to
 * overturn it, so the persona it uses is usually still paused from an
 * earlier run. When it can post, the test blocks a post and asserts the
 * reason and the pause; when it cannot, it asserts the composer says so and
 * will not send. Both are what a real author sees.
 *
 * Every thread and post this suite creates is removed by its author at the
 * end, so nothing accumulates on the grant.
 */
import { test, expect, bootstrapToken } from './baseTest.js'

// A Kohesio project on the shared graph: Asenovgrad's air quality grant.
const GRANT = 'Q7447902'
const RUN = String(Date.now())
const PW = process.env.PERSONA_PASSWORD || 'TestPass123!'
const CHECKED = 60_000
// A 2×2 JPEG. The upload pipeline re-encodes whatever it is given.
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////'
  + '////////////////////wAALCAACAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/'
  + '2gAIAQEAAD8AN//Z', 'base64')

async function login(request, email) {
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
  const opts = token ? { headers: { Authorization: `Bearer ${token}` } } : {}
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

async function personaPage(browser, token) {
  const proxy = process.env.PLAYWRIGHT_PROXY ? { proxy: { server: process.env.PLAYWRIGHT_PROXY } } : {}
  // An empty storage state: Playwright applies the project's saved login
  // (auth.json) to every context it creates, so "anonymous" has to say so.
  const anonymous = token ? {} : { storageState: { cookies: [], origins: [] } }
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, ...proxy, ...anonymous })
  if (token) await ctx.addInitScript((t) => { globalThis.__FONTEM_BOOTSTRAP_TOKEN__ = t }, token)
  return { ctx, pg: await ctx.newPage() }
}

test.describe('Discussions', () => {
  test.describe.configure({ mode: 'serial' })
  test.setTimeout(150_000)

  const made = { thread: null, posts: [], viewerPosts: [] }

  test.afterAll(async ({ request }) => {
    const author = await bootstrapToken()
    for (const id of made.posts) await api(request, author, 'DELETE', `/discussions/posts/${id}`)
    if (made.viewerPosts.length) {
      const viewer = await login(request, 'permui-viewer@example.com')
      for (const id of made.viewerPosts) await api(request, viewer, 'DELETE', `/discussions/posts/${id}`)
    }
    if (made.thread) {
      const t = (await api(request, author, 'GET', `/discussions/${made.thread}`)).body
      const opening = t?.posts?.find((p) => p.is_opening)
      if (opening) await api(request, author, 'DELETE', `/discussions/posts/${opening.id}`)
    }
  })

  test('DISC-01: anonymous readers see the grant and its discussions', async ({ browser, request }) => {
    const list = await api(request, null, 'GET', `/discussions?entity_type=grant&entity_id=${GRANT}`)
    expect(list.status).toBe(200)
    expect(Array.isArray(list.body.items)).toBe(true)

    // The scripted moderator answers the worker inside the cluster only.
    const mock = await request.post('/capi/mock-llm/moderation/v1/chat/completions',
      { data: { messages: [] }, failOnStatusCode: false })
    expect(mock.status()).not.toBe(200)

    const { ctx, pg } = await personaPage(browser, null)
    try {
      await pg.goto(`/grant/${GRANT}`)
      await expect(pg.getByTestId('grant-title')).toContainText(/air quality|Asenovgrad/i, { timeout: 25_000 })
      await expect(pg.getByTestId('discussions-panel')).toBeVisible()
      await pg.getByTestId('discussions-start').click()
      await expect(pg.getByTestId('discussion-composer')).toContainText(/sign in/i)
    } finally {
      await ctx.close()
    }
  })

  test('DISC-02: start a discussion, see it checked and published, comment', async ({ page }) => {
    const title = `E2E discussion ${RUN}`
    await page.goto(`/grant/${GRANT}`)
    await page.getByTestId('discussions-start').click()
    await page.getByTestId('composer-title').fill(title)
    await page.getByTestId('composer-body').fill('Which contractors carried out the monitoring stations? (e2e)')
    await page.getByTestId('composer-send').click()
    await expect(page.getByTestId('composer-published')).toBeVisible({ timeout: CHECKED })

    const link = page.getByTestId('discussion-link').filter({ hasText: title })
    await expect(link).toBeVisible()
    await link.click()
    await expect(page.getByTestId('discussion-title')).toHaveText(title)
    made.thread = page.url().split('/discussions/')[1]
    expect(made.thread).toMatch(/^[0-9a-f-]{36}$/)
    await expect(page.getByTestId('discussion-entity')).toContainText('Grant')

    await page.getByTestId('post-composer').getByTestId('composer-body').fill('The budget table lists three of them. (e2e)')
    await page.getByTestId('post-composer').getByTestId('composer-send').click()
    await expect(page.getByTestId('composer-published')).toBeVisible({ timeout: CHECKED })
    await expect(page.getByText('The budget table lists three of them. (e2e)')).toBeVisible()
  })

  test('DISC-03: voices and reports from other readers', async ({ request }) => {
    test.skip(!made.thread, 'needs DISC-02')
    const author = await bootstrapToken()
    const viewer = await login(request, 'permui-viewer@example.com')
    const contrib = await login(request, 'permui-contrib@example.com')

    const on = await api(request, viewer, 'POST', `/discussions/${made.thread}/voice`)
    expect(on).toEqual({ status: 200, body: { voices: 1, voiced: true } })
    const off = await api(request, viewer, 'POST', `/discussions/${made.thread}/voice`)
    expect(off.body).toEqual({ voices: 0, voiced: false })
    expect((await api(request, author, 'POST', `/discussions/${made.thread}/voice`)).status).toBe(400)

    const thread = (await api(request, null, 'GET', `/discussions/${made.thread}`)).body
    const comment = thread.posts.find((p) => !p.is_opening)
    const report = await api(request, contrib, 'POST', `/discussions/posts/${comment.id}/report`,
      { reason: 'off_topic', details: 'e2e' })
    expect(report).toEqual({ status: 200, body: { reported: true } })
  })

  test('DISC-04: an uncertain check holds the post for a moderator', async ({ request }) => {
    test.skip(!made.thread, 'needs DISC-02')
    const author = await bootstrapToken()
    const posted = await api(request, author, 'POST', `/discussions/${made.thread}/posts`,
      { body: 'The director pockets the difference. E2E-MODERATE:review' })
    expect(posted.status).toBe(201)
    expect(posted.body.status).toBe('pending')
    made.posts.push(posted.body.id)

    const post = await settled(request, author, posted.body.id)
    expect(post.status).toBe('held')
    const seenByAnyone = (await api(request, null, 'GET', `/discussions/${made.thread}`)).body
    expect(seenByAnyone.posts.map((p) => p.id)).not.toContain(posted.body.id)
    const seenByAuthor = (await api(request, author, 'GET', `/discussions/${made.thread}`)).body
    expect(seenByAuthor.posts.find((p) => p.id === posted.body.id)?.status).toBe('held')

    const removed = await api(request, author, 'DELETE', `/discussions/posts/${posted.body.id}`)
    expect(removed.body.status).toBe('removed')
  })

  test('DISC-06: a photo waits for a moderator', async ({ request }) => {
    test.skip(!made.thread, 'needs DISC-02')
    const author = await bootstrapToken()
    const thread = (await api(request, author, 'GET', `/discussions/${made.thread}`)).body
    const opening = thread.posts.find((p) => p.is_opening)
    const res = await request.post(`/capi/discussions/posts/${opening.id}/photos`, {
      headers: { Authorization: `Bearer ${author}` },
      multipart: { file: { name: 'site.jpg', mimeType: 'image/jpeg', buffer: JPEG }, caption: 'e2e' },
    })
    // The author is the shared e2e account, and a user may add 20 photos in
    // any 24 hours, removed ones included. A day of promote and attest runs
    // (both upload here) can use them all: testing hit it on 2026-10-30 after
    // 20 runs. That answer is the quota working, so check it is the quota and
    // say plainly that the moderation half did not run.
    if (res.status() === 429) {
      const body = await res.json()
      expect(body.reason, JSON.stringify(body)).toBe('photos_daily')
      expect(Number(res.headers()['retry-after'])).toBeGreaterThan(0)
      test.skip(true, 'the shared e2e account used its 20 photos for the day; the quota answered as it should')
    }
    expect(res.status(), await res.text()).toBe(201)
    const photo = await res.json()
    expect(photo.status).toBe('pending')

    const mine = (await api(request, author, 'GET', `/discussions/${made.thread}`)).body
    expect(mine.posts.find((p) => p.is_opening).photos.map((p) => p.status)).toEqual(['pending'])
    const anyone = (await api(request, null, 'GET', `/discussions/${made.thread}`)).body
    expect(anyone.posts.find((p) => p.is_opening).photos).toEqual([])

    const removed = await api(request, author, 'DELETE', `/discussions/photos/${photo.id}`)
    expect(removed.body.status).toBe('removed')
  })

  test('DISC-07: starting a discussion follows it, and the list counts what is new', async ({ request }) => {
    test.skip(!made.thread, 'needs DISC-02')
    const author = await bootstrapToken()
    const viewer = await login(request, 'permui-viewer@example.com')
    // The author opens the thread: nothing is new to them now.
    await api(request, author, 'GET', `/discussions/${made.thread}`)
    const posted = await api(request, viewer, 'POST', `/discussions/${made.thread}/posts`,
      { body: 'Following this one. (e2e)' })
    expect(posted.status).toBe(201)
    made.viewerPosts.push(posted.body.id)
    expect((await settled(request, viewer, posted.body.id)).status).toBe('published')

    const list = (await api(request, author, 'GET', '/discussions/following?limit=50')).body
    const entry = list.items.find((d) => d.id === made.thread)
    expect(entry?.new_posts).toBeGreaterThanOrEqual(1)
  })

  test('DISC-05: a blocked post says why and pauses its author', async ({ browser, request }) => {
    test.skip(!made.thread, 'needs DISC-02')
    const outsider = await login(request, 'permui-outsider@example.com')
    const status = (await api(request, outsider, 'GET', '/discussions/posting-status')).body
    const { ctx, pg } = await personaPage(browser, outsider)
    try {
      await pg.goto(`/discussions/${made.thread}`)
      const composer = pg.getByTestId('post-composer')
      await expect(composer).toBeVisible({ timeout: 25_000 })
      if (status.can_post) {
        await composer.getByTestId('composer-body').fill('You are all pigs. E2E-MODERATE:block')
        await composer.getByTestId('composer-send').click()
        await expect(pg.getByTestId('composer-blocked')).toBeVisible({ timeout: CHECKED })
        await expect(pg.getByTestId('composer-reason')).toContainText('insults a person')
        await expect(pg.getByTestId('composer-blocked')).toContainText(/post again at/i)
        const after = (await api(request, outsider, 'GET', '/discussions/posting-status')).body
        expect(after.reason).toBe('cooldown')
        // Removing the post does not lift the pause; it keeps the thread tidy.
        const mine = (await api(request, outsider, 'GET', `/discussions/${made.thread}`)).body
          .posts.find((p) => p.mine && p.status === 'blocked')
        if (mine) await api(request, outsider, 'DELETE', `/discussions/posts/${mine.id}`)
      } else {
        await expect(composer.getByTestId('composer-paused')).toBeVisible()
        await composer.getByTestId('composer-body').fill('Trying again.')
        await expect(composer.getByTestId('composer-send')).toBeDisabled()
        const refused = await api(request, outsider, 'POST', `/discussions/${made.thread}/posts`,
          { body: 'Trying again.' })
        expect(refused.status).toBe(429)
        expect(refused.body.reason).toBe(status.reason)
      }
    } finally {
      await ctx.close()
    }
  })
})
