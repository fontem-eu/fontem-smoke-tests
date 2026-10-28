/**
 * Guided tours and badges (fontem-web src/onboarding/, community-api
 * src/domain/achievement.py), in a real browser.
 *
 *   TOUR-01 — a first visit to the home page, signed out, gets the welcome
 *             tour; Done ends it, and a reload does not bring it back.
 *   TOUR-02 — a visitor arriving on a shared link is offered the tour
 *             instead; "No thanks" ends the offer, and the home page does
 *             not then start it on them.
 *   TOUR-03 — an account that has not seen the account tour gets it on its
 *             first page; Esc skips it, and the account remembers.
 *   TOUR-04 — the first time the story editor opens, the story tour walks
 *             its steps; the account remembers it done.
 *   TOUR-05 — an automated browser gets no tour and no offer. The rest of
 *             the suite depends on this: an overlay would block its clicks.
 *   ACH-01  — opening the Atlas earns "Map reader": a toast, and the record.
 *   ACH-02  — a badge awarded on the server reaches the open tab live: a
 *             toast and the bell.
 *   ACH-03  — anyone else sees only a profile's public badges.
 *
 * The tours do not start in an automated browser (navigator.webdriver), so
 * these tests turn the flag off for their own contexts. A fresh account per
 * run carries the account tour and the badges, and is deleted at the end.
 * The story tour needs an account that can write stories, so it borrows the
 * shared one and puts its tours back to "done" afterwards.
 */
import { test, expect, bootstrapToken } from './baseTest.js'
import { request as playwrightRequest } from '@playwright/test'

const RUN = String(Date.now())
const FRESH = { email: `onboarding-${RUN}@example.com`, password: `Onboarding-${RUN}!`, name: 'Onboarding E2E' }
const EMPTY = { storageState: { cookies: [], origins: [] } }
const POPOVER = '.driver-popover.dargle-tour'
const START_TIMEOUT = 20_000

const fresh = { token: '', id: '' }
const made = { story: null }

async function api(request, token, method, path, data) {
  const opts = token ? { headers: { Authorization: `Bearer ${token}` } } : {}
  if (data !== undefined) opts.data = data
  const r = await request[method.toLowerCase()](`/capi${path}`, opts)
  return { status: r.status(), body: await r.json().catch(() => null) }
}

/** A browser context as a person would have it: not automated, cookies answered. */
async function personContext(browser, { token = '', automated = false } = {}) {
  const proxy = process.env.PLAYWRIGHT_PROXY ? { proxy: { server: process.env.PLAYWRIGHT_PROXY } } : {}
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, ...proxy, ...EMPTY })
  if (!automated) {
    await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false }))
  }
  await ctx.addInitScript(() => {
    if (!localStorage.getItem('gmr-cookie-consent')) localStorage.setItem('gmr-cookie-consent', 'declined')
  })
  if (token) await ctx.addInitScript((t) => { globalThis.__FONTEM_BOOTSTRAP_TOKEN__ = t }, token)
  return { ctx, page: await ctx.newPage() }
}

/** Walk a tour to its end with Next; returns the step titles. */
async function walk(page) {
  const pop = page.locator(POPOVER)
  const titles = []
  for (let i = 0; i < 10; i += 1) {
    await expect(pop.locator('.driver-popover-progress-text')).toHaveText(new RegExp(`^${i + 1} of \\d+$`))
    titles.push(await pop.locator('.driver-popover-title').textContent())
    const next = pop.locator('.driver-popover-next-btn')
    const last = (await next.textContent()).trim() === 'Done'
    await next.click()
    if (last) break
  }
  await expect(pop).toHaveCount(0)
  return titles
}

async function tours(request, token) {
  return (await api(request, token, 'GET', '/users/me/onboarding')).body?.tours || {}
}

test.describe('Onboarding', () => {
  test.describe.configure({ mode: 'serial' })
  test.setTimeout(90_000)

  test.beforeAll(async ({ baseURL }) => {
    const request = await playwrightRequest.newContext({ baseURL, ignoreHTTPSErrors: true })
    try {
      const r = await request.post('/capi/auth/register', { data: FRESH })
      expect(r.ok(), await r.text()).toBe(true)
      const body = await r.json()
      fresh.token = body.access_token
      fresh.id = body.user.id
    } finally {
      await request.dispose()
    }
  })

  test.afterAll(async ({ baseURL }) => {
    const request = await playwrightRequest.newContext({ baseURL, ignoreHTTPSErrors: true })
    try {
      if (fresh.token) await api(request, fresh.token, 'DELETE', '/users/me')
      const shared = await bootstrapToken()
      if (made.story) await api(request, shared, 'DELETE', `/data-stories/${made.story}`)
      for (const tour of ['welcome', 'account', 'story']) {
        await api(request, shared, 'PUT', `/users/me/tours/${tour}`, { status: 'done' })
      }
    } finally {
      await request.dispose()
    }
  })

  test('TOUR-01: a first visit to the home page gets the welcome tour, once', async ({ browser }) => {
    const { ctx, page } = await personContext(browser)
    try {
      await page.goto('/')
      await expect(page.locator(POPOVER)).toBeVisible({ timeout: START_TIMEOUT })
      const titles = await walk(page)
      expect(titles[0]).toBe('Welcome to Dargle')
      expect(titles).toContain('Search anything')
      expect(titles).toContain('Ask the assistant')
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('dargle-onboarding')))
      expect(stored.tours.welcome).toBe('done')

      await page.reload()
      await expect(page.getByTestId('feed')).toBeVisible()
      await page.waitForTimeout(4000)
      await expect(page.locator(POPOVER)).toHaveCount(0)
    } finally {
      await ctx.close()
    }
  })

  test('TOUR-02: a shared link offers the tour; "No thanks" ends the offer', async ({ browser }) => {
    const { ctx, page } = await personContext(browser)
    try {
      await page.goto('/countries')
      await expect(page.getByTestId('tour-offer')).toBeVisible({ timeout: START_TIMEOUT })
      await expect(page.locator(POPOVER)).toHaveCount(0)
      await page.getByTestId('tour-offer-decline').click()
      await expect(page.getByTestId('tour-offer')).toHaveCount(0)

      await page.goto('/')
      await expect(page.getByTestId('feed')).toBeVisible()
      await page.waitForTimeout(4000)
      await expect(page.locator(POPOVER)).toHaveCount(0)
    } finally {
      await ctx.close()
    }
  })

  test('TOUR-03: a new account gets the account tour; Esc skips it for good', async ({ browser, request }) => {
    const { ctx, page } = await personContext(browser, { token: fresh.token })
    try {
      await page.goto('/')
      const pop = page.locator(POPOVER)
      await expect(pop).toBeVisible({ timeout: START_TIMEOUT })
      await expect(pop.locator('.driver-popover-title')).toHaveText("You're in")
      await page.keyboard.press('Escape')
      await expect(pop).toHaveCount(0)
      await expect.poll(async () => (await tours(request, fresh.token)).account).toBe('skipped')
    } finally {
      await ctx.close()
    }
  })

  test('TOUR-04: the story editor gets its tour the first time', async ({ page, request }) => {
    const shared = await bootstrapToken()
    const r = await api(request, shared, 'POST', '/data-stories', { title: `Onboarding E2E ${RUN}` })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    made.story = r.body.id
    expect((await api(request, shared, 'DELETE', '/users/me/tours')).status).toBe(204)
    // The suite's saved login marks every tour seen; this tab starts from
    // nothing, once (a reload must keep what the tour itself records).
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('__onboarding_fresh__')) {
        localStorage.removeItem('dargle-onboarding')
        sessionStorage.setItem('__onboarding_fresh__', '1')
      }
      Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false })
    })

    await page.goto(`/stories/${made.story}/edit`)
    await expect(page.locator(POPOVER)).toBeVisible({ timeout: START_TIMEOUT })
    const titles = await walk(page)
    expect(titles[0]).toBe('Lead with the finding')
    expect(titles.at(-1)).toBe('Review, then publish')
    await expect.poll(async () => (await tours(request, shared)).story).toBe('done')
  })

  test('TOUR-05: an automated browser gets no tour and no offer', async ({ browser }) => {
    const { ctx, page } = await personContext(browser, { automated: true })
    try {
      await page.goto('/')
      await expect(page.getByTestId('feed')).toBeVisible()
      await page.waitForTimeout(4000)
      await expect(page.locator(POPOVER)).toHaveCount(0)
      await page.goto('/countries')
      await page.waitForTimeout(2000)
      await expect(page.getByTestId('tour-offer')).toHaveCount(0)
    } finally {
      await ctx.close()
    }
  })

  test('ACH-01: opening the Atlas earns "Map reader"', async ({ browser, request }) => {
    // Automated on purpose: no tour over the page, and badges do not wait for one.
    const { ctx, page } = await personContext(browser, { token: fresh.token, automated: true })
    try {
      await page.goto('/map')
      await expect(page.getByTestId('toast-success').filter({ hasText: 'Badge earned: Map reader' }))
        .toBeVisible({ timeout: START_TIMEOUT })
      const earned = (await api(request, fresh.token, 'GET', '/users/me/onboarding')).body.achievements
      expect(earned.map((a) => a.code)).toContain('explored_map')
    } finally {
      await ctx.close()
    }
  })

  test('ACH-02: a badge awarded on the server reaches the open tab and the bell', async ({ browser, request }) => {
    const { ctx, page } = await personContext(browser, { token: fresh.token, automated: true })
    try {
      await page.goto('/')
      await expect(page.getByTestId('notifications-bell')).toBeVisible()
      // Saying who you are earns "Introduced" — done from outside this tab,
      // so the only way it can know is the live stream.
      const r = await api(request, fresh.token, 'PUT', '/users/me/profile', { summary: 'Reads budgets.' })
      expect(r.status).toBe(200)
      await expect(page.getByTestId('toast-success').filter({ hasText: 'Badge earned: Introduced' }))
        .toBeVisible({ timeout: START_TIMEOUT })
      await expect(page.getByTestId('notifications-unread')).toBeVisible()
      await page.getByTestId('notifications-bell').click()
      await expect(page.getByTestId('notifications-menu')).toContainText('You earned a badge: Introduced')
    } finally {
      await ctx.close()
    }
  })

  test('ACH-03: anyone else sees only the public badges', async ({ request, baseURL }) => {
    const own = (await api(request, fresh.token, 'GET', `/users/${fresh.id}/achievements`)).body.items
    expect(own.map((a) => a.code).sort()).toEqual(['explored_map', 'profile_complete'])
    const anon = await playwrightRequest.newContext({ baseURL, ignoreHTTPSErrors: true, ...EMPTY })
    try {
      const r = await anon.get(`/capi/users/${fresh.id}/achievements`)
      expect((await r.json()).items).toEqual([])
    } finally {
      await anon.dispose()
    }
  })
})
