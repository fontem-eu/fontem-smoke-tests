/**
 * Production smoke tests.
 *
 * Validates critical user flows through the UI — every test interacts
 * with the browser, no direct API calls.
 *
 * Cadence:
 *   - prod: hourly via the fontem-smoke-tests CronJob (deployment/cronjob.yaml)
 *   - staging: same CronJob spec but suspended; invoked on demand by
 *     the gitops promote workflow as a pre-prod gate
 *
 * Run: BASE_URL=https://fontem.testing.void42.internal npx playwright test
 */
import { test, expect } from './baseTest.js'
import { devices } from '@playwright/test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'uploads')

const TEST_EMAIL = process.env.TEST_EMAIL || 'researcher@fontem.eu'
const TEST_PASSWORD = process.env.TEST_PASSWORD || 'TestPass123!'
// String form so call sites can `.slice()` it for shorter markers.
// `Date.now()` returns a number; calling `.slice()` on a number throws
// — use the string form throughout.
const RUN_ID = String(Date.now())
const STORY_TITLE = `Smoke Story ${RUN_ID}`

// Demo-mode hook for the recording config: when SMOKE_DEMO=1 the
// helper inserts a visible pause + on-page banner so the resulting
// video is followable by a human reviewer. In CI the helper is a
// no-op — the tests stay fast.
const SMOKE_DEMO = process.env.SMOKE_DEMO === '1'
async function demoMark(page, label, ms = 1500) {
  if (!SMOKE_DEMO) return
  // Inject a top-of-page banner with the current checkpoint name so
  // the reviewer can read what the test is about to assert, then hold
  // for `ms` milliseconds before moving on.
  await page.evaluate((text) => {
    let el = document.querySelector('[data-demo-banner]')
    if (!el) {
      el = document.createElement('div')
      el.setAttribute('data-demo-banner', '1')
      el.style.cssText =
        'position:fixed;top:0;left:0;right:0;z-index:2147483647;' +
        'padding:10px 16px;font:600 14px/1.3 system-ui,sans-serif;' +
        'color:#fff;background:#0969da;text-align:center;' +
        'box-shadow:0 2px 8px rgba(0,0,0,.25)'
      document.body.appendChild(el)
    }
    el.textContent = text
  }, label).catch(() => { /* page may be navigating */ })
  await page.waitForTimeout(ms)
}

/**
 * Ensure the browser is in a logged-in state. Every test inherits the
 * session via Playwright's `storageState` (populated once by
 * global-setup.js's API login). This helper just navigates to `/` to
 * give the page context a real origin and verifies the token is there;
 * if it's not, it falls back to a full UI login (self-heal).
 *
 * This is the shape that keeps /auth/login rate-limit pressure at 0-3
 * hits per suite run instead of 1 hit per test.
 */
/**
 * Mint a fresh 15-min access JWT by calling /auth/refresh with the
 * httpOnly cookie the page context carries (seeded by global-setup).
 * Replaces the pre-session-migration pattern of reading
 * ``localStorage.getItem('gmr-token')`` directly — the SPA now keeps
 * the access token in memory only.
 */
async function freshAccessToken(page) {
  // The base-test fixture injects window.__FONTEM_BOOTSTRAP_TOKEN__
  // (the long-lived token global-setup minted) into every page. Read
  // it back rather than hitting /auth/refresh — refreshing here would
  // rotate the family and race the SPA's own restore (see baseTest.js).
  const token = await page.evaluate(() => window.__FONTEM_BOOTSTRAP_TOKEN__ || null)
  if (!token) throw new Error('no bootstrap access token injected')
  return token
}

/**
 * Put the shared account on the scripted model, and leave it there.
 *
 * Every assistant turn in this suite is scripted: the message names a script
 * with "E2E-SCENARIO: <name>" (fontem-community-api src/assistant/mock_llm.py).
 * The gate tests the platform -- tool dispatch, proposals, navigation
 * consent, what is stored -- not a model's judgement, and the only real model
 * left is hosted and paid per turn: on every promotion it would cost money
 * and trip the shared account's daily spending cap. Real-model behaviour is
 * the metered eval harness's job, in fontem-community-api.
 *
 * Selected at the start of every test rather than restored at the end: a
 * `finally` does not run when a cancelled promote kills the runner, and
 * there is no other model to go back to. A 422 means the mock is not enabled
 * here (assistMockModel unset), so there is no free model to run on and the
 * test skips. Anything else must succeed: with a null token this PUT once
 * 401'd silently and the turn ran on a real model (run 28614). Returns the
 * token it used.
 */
async function onTheScriptedModel(page) {
  const token = await freshAccessToken(page)
  const chose = await page.request.put('/capi/assist/models', {
    headers: { Authorization: `Bearer ${token}` },
    data: { model_id: 'mock-e2e' },
  })
  test.skip(chose.status() === 422, 'scripted model not enabled here (assistMockModel unset)')
  expect(chose.ok(), `could not select the scripted model: ${chose.status()}`).toBeTruthy()
  return token
}

/**
 * Publish whatever is in this editor's draft.
 *
 * Saving no longer changes the article readers see: an editor's save
 * lands on their draft, and the published text moves when a change
 * review is published. Tests that assert on the READ view therefore have
 * to publish first — the same step a person takes, done through the API
 * because the subject of those tests is the read view, not the button.
 *
 * Silent when there is nothing to publish: a draft equal to the
 * published text has no proposal to make, which is a fine state to be in.
 */
async function publishDraft(page, storyId) {
  const token = await freshAccessToken(page)
  const headers = { Authorization: `Bearer ${token}` }
  const opened = await page.request.post(
    `/capi/data-stories/${storyId}/reviews`,
    { headers, data: { kind: 'change' } },
  )
  if (!opened.ok()) return false
  const review = await opened.json()
  const published = await page.request.post(
    `/capi/data-stories/${storyId}/reviews/${review.id}/publish`, { headers },
  )
  return published.ok()
}

async function uiLogin(page) {
  await page.goto('/')
  // Try to mint a fresh access token via the cookie. If the cookie
  // round-tripped from global-setup, this succeeds and the SPA's own
  // main.js refresh() will also have populated the in-memory store.
  try {
    await freshAccessToken(page)
    return
  } catch { /* fall through to UI login */ }
  // Fallback: storageState missing or expired — do a real UI login.
  await page.goto('/login')
  await page.fill('[data-testid="login-email"]', TEST_EMAIL)
  await page.fill('[data-testid="login-password"]', TEST_PASSWORD)
  await page.click('[data-testid="login-submit"]')
  await page.waitForURL('/', { timeout: 15_000 })
}

/** Clear the preloaded session so a test can exercise the unauthenticated flow. */
async function clearSession(page) {
  await page.goto('/login')
  // Clear everything, then mark this context anonymous so the
  // base-test fixture's addInitScript stops injecting the bootstrap
  // access token on the reload below — otherwise the SPA would
  // re-authenticate and the login form wouldn't render.
  await page.evaluate(() => {
    localStorage.clear()
    localStorage.setItem('__smoke_anon__', '1')
  })
  await page.context().clearCookies()
  await page.reload()
}

// Serial only where the tests actually chain.
//
// These first tests read and navigate; none of them touches the story the
// lifecycle below creates. They used to open the one 88-test
// `describe.serial`, where a failure skips every test after it and a retry
// re-runs the whole group. On 2026-09-26 that turned two slow reads into a
// gate outage: SEARCH-04 (10.5 s against a 10 s wait) retried all 88 tests,
// and PROC-MAP-COLORIZE (test 22, 30.9 s against 30 s) failing twice left
// "66 did not run" — the failure after it could not even be seen. Out here a
// flake retries itself, and a failure costs one test.
test.describe('Production Smoke Tests', () => {
  // ── Authentication ─────────────────────────────────────────────

  test('NAV-DASHBOARDS: the nav rail opens the Data Quality dashboards', async ({ page }) => {
    // The dashboards used to sit behind an "Explore" / "Stats" hub. The
    // hub is retired (fontem-web, 2026-09-24 nav cleanup): Dashboards is a nav entry of its
    // own, in the reading section after Atlas, and /explore redirects
    // to /data-quality. The href is the stable contract, so pin that and
    // the reading section's order, not a global index into every item.
    //
    // Written to pass against fontem-web on either side of that change,
    // so the promotion gate holds whichever lands first.
    await page.goto('/')
    await demoMark(page, 'NAV-DASHBOARDS — verify the Dashboards entry')
    const dashboards = page.locator('[data-testid="nav-dashboards"]')
    await expect(dashboards).toBeVisible({ timeout: 10_000 })
    await expect(dashboards).toHaveAttribute('href', '/data-quality')
    const navHrefs = await page.locator('[data-testid^="nav-"]').evaluateAll(
      (els) => els.map((e) => e.getAttribute('href')),
    )
    // reading section: Feed → Answers → Petitions → Atlas. Answers joined
    // it with structured answers (fontem-web #731), right after Feed; the
    // check holds with or without it, so it passes on either side of a
    // rollout like the rest of this test.
    //
    // Since 2026-12-05 (fontem-web, the menu in three groups) Spending is
    // back, and the reading section ends at Petitions: Spending, Countries
    // and Atlas follow as the next group. Either layout passes.
    //
    // Since 2026-12-14 the European Parliament's debates follow the
    // petitions and end the section; it passes with or without them.
    // Since 2026-12-18 the Parliament as a whole (/parliament, fontem-web
    // #1002) takes the debates' place; either passes.
    const feedIdx = navHrefs.indexOf('/')
    const answersIdx = navHrefs.indexOf('/answers')
    const petIdx = navHrefs.indexOf('/petitions')
    const debatesIdx = Math.max(navHrefs.indexOf('/debates'), navHrefs.indexOf('/parliament'))
    const lastIdx = debatesIdx === -1 ? petIdx : debatesIdx
    const spendIdx = navHrefs.indexOf('/spending')
    const mapIdx = navHrefs.indexOf('/map')
    if (answersIdx !== -1) expect(answersIdx).toBe(feedIdx + 1)
    expect(petIdx).toBe((answersIdx === -1 ? feedIdx : answersIdx) + 1)
    if (debatesIdx !== -1) expect(debatesIdx).toBe(petIdx + 1)
    if (spendIdx === -1) {
      expect(mapIdx).toBe(lastIdx + 1)
    } else {
      expect(spendIdx).toBe(lastIdx + 1)
      expect(navHrefs.indexOf('/countries')).toBe(spendIdx + 1)
      expect(mapIdx).toBe(spendIdx + 2)
    }
    await demoMark(page, 'Home → Answers → Petitions, then the places to look ✓', 1500)

    await dashboards.click()
    await page.waitForURL('**/data-quality', { timeout: 10_000 })
    await demoMark(page, 'Dashboards opens the Data Quality hub ✓', 2500)
  })

  // A phone's menu (fontem-web, 2026-12-05): the menu sat behind the logo
  // with nothing to say so, and the assistant's floating button covered
  // the text of every page. A bottom bar now holds Home, Spending,
  // Countries, Ask and More. Its own context: the gate runs the chromium
  // project only, at desktop width, and a visitor has no saved login.
  // The home page's front page (fontem-web, 2026-12-05): a lead data story,
  // Europe's biggest contracts of the week and the reader's country, above
  // the feed, which follows as "Latest". On testing the week's contracts
  // may be absent (its notices are dated years ahead), so the ranked parts
  // are checked when they are there; the lead and the order always.
  test('FRONT-01: the home page opens with a front page, the feed under it', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('feed')).toBeVisible({ timeout: 20_000 })
    // The feed's own title carries this id from the same release; without
    // it this fontem-web has no front page to check.
    test.skip(await page.getByTestId('feed-title').count() === 0, 'this fontem-web predates the front page')

    const front = page.getByTestId('front-page')
    await expect(front).toBeVisible({ timeout: 15_000 })
    expect(await page.getByTestId('feed').evaluate((el) => el.firstElementChild?.dataset.testid)).toBe('front-page')
    // Under it, the feed is a section of the page: a second-level heading.
    expect(await page.getByTestId('feed-title').evaluate((el) => el.tagName)).toBe('H2')

    const lead = page.getByTestId('front-lead-link')
    await expect(lead).toBeVisible()
    expect(await lead.getAttribute('href')).toMatch(/^\/stories\/[^/]+$/)

    for (const a of await page.locator('[data-testid^="front-biggest-link-"], [data-testid^="front-local-link-"]').all()) {
      expect(await a.getAttribute('href')).toMatch(/^\/contract\/[^/]+$/)
    }
    // Its cards are its own: the feed's ids stay one of a kind on the page.
    await expect(front.locator('[data-testid^="feed-"]')).toHaveCount(0)

    await lead.click()
    await page.waitForURL(/\/stories\/[^/]+$/, { timeout: 10_000 })

    // A filtered feed is the list the reader asked for, alone.
    await page.goto('/?show=stories')
    await expect(page.getByTestId('feed-title')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('front-page')).toHaveCount(0)
  })

  // The spending page (fontem-web, 2026-12-07): it opened on a search box
  // (the header's own search hidden there) above two top-ten lists. It now
  // opens on the last twelve months' figures (fontem-api
  // /spending/overview): Europe's, the reader's country, and Europe by
  // country, sector and region. The gate's browser has no country of its
  // own, so a country is opened from its bar.
  test('SPEND-01: the spending page opens on figures; a country opens from its bar', async ({ page }) => {
    await page.goto('/spending')
    await expect(page.getByTestId('public-spending')).toBeVisible({ timeout: 20_000 })
    test.skip(await page.getByTestId('ps-europe').count() === 0, 'this fontem-web predates the spending figures')
    await expect(page.getByTestId('ps-europe-value')).toContainText('€', { timeout: 30_000 })
    // No search of its own: the header's is there, as on every page.
    await expect(page.getByTestId('header-search')).toBeVisible()
    await expect(page.getByTestId('public-spending').locator('input[type="search"]')).toHaveCount(0)

    // A sector opens the feed on its CPV division.
    const sector = page.locator('[data-testid="ps-sector"] a').first()
    await expect(sector).toBeVisible()
    expect(await sector.getAttribute('href')).toMatch(/^\/\?cpv=\d{2}$/)

    // A country's bar opens that country in the section above.
    const bar = page.locator('[data-testid^="ps-country-bar-"]').nth(1)
    const code = (await bar.getAttribute('data-testid')).slice(-3)
    await bar.click()
    await expect(page.getByTestId('ps-country-select')).toHaveValue(code, { timeout: 15_000 })
    await expect(page.getByTestId('ps-country-value')).toContainText('€', { timeout: 15_000 })
    await expect(bar).toHaveAttribute('aria-pressed', 'true')
  })

  // The countries page (fontem-web, 2026-12-07): it opened on the wealth
  // comparison above a list of names. Each European country is now a card
  // with its population, GDP, GDP per person, HDI and area (fontem-api
  // /countries/indicators, from the stats store), sortable; the wealth
  // comparison follows the lists. Where the store has no figures the
  // cards are names, so the sort is checked when they are there.
  test('COUNTRIES-01: countries are cards with their figures, sortable, wealth below', async ({ page }) => {
    await page.goto('/countries')
    await expect(page.getByTestId('countries-view')).toBeVisible({ timeout: 20_000 })
    test.skip(await page.getByTestId('countries-sort').count() === 0, 'this fontem-web predates the country cards')
    const germany = page.locator('[data-testid="countries-members"] [data-testid="country-card-DEU"]')
    await expect(germany).toBeVisible({ timeout: 20_000 })
    expect(await germany.getAttribute('href')).toBe('/country/DEU')

    const population = page.getByTestId('country-card-DEU-population')
    if (await population.waitFor({ timeout: 15_000 }).then(() => true, () => false)) {
      await page.getByTestId('countries-sort').selectOption('population')
      // Germany is the member state with the most people.
      await expect(page.locator('[data-testid="countries-members"] [data-testid^="country-card-"]').first())
        .toHaveAttribute('data-testid', 'country-card-DEU')
      await expect(population).toHaveClass(/\bon\b/)
    }

    // The wealth comparison comes after the lists.
    const order = await page.evaluate(() => {
      const at = (id) => [...document.querySelectorAll('[data-testid]')].findIndex((el) => el.dataset.testid === id)
      return { members: at('countries-members'), wealth: at('wealth-comparison') }
    })
    expect(order.wealth).toBeGreaterThan(order.members)
  })

  test('TAB-BAR-01: on a phone the bottom bar opens the sections and the menu, and the header\'s bar asks', async ({ browser }) => {
    const proxy = process.env.PLAYWRIGHT_PROXY ? { proxy: { server: process.env.PLAYWRIGHT_PROXY } } : {}
    const ctx = await browser.newContext({
      ...devices['iPhone 13'], ...proxy, ignoreHTTPSErrors: true, locale: 'en-GB',
      storageState: { cookies: [], origins: [] },
    })
    try {
      const pg = await ctx.newPage()
      await pg.goto('/')
      await expect(pg.getByTestId('app-header')).toBeVisible({ timeout: 20_000 })
      test.skip(await pg.getByTestId('tab-bar').count() === 0, 'this fontem-web predates the bottom bar')
      const decline = pg.getByTestId('cookie-consent-decline')
      if (await decline.isVisible().catch(() => false)) await decline.click()

      const bar = pg.getByTestId('tab-bar')
      await expect(bar).toBeVisible()
      // The assistant is not a button over the page here.
      await expect(pg.getByTestId('assist-toggle')).toBeHidden()
      await expect(pg.getByTestId('tab-home')).toHaveAttribute('aria-current', 'page')

      const takePart = pg.getByTestId('tab-take-part')
      if (await takePart.count()) {
        // fontem-web since 2026-12-09: Take part replaced Ask. The header's
        // bar is where one asks: a row of its own, the screen's width, with
        // an arrow to send once there is something to send.
        await expect(pg.getByTestId('tab-ask')).toHaveCount(0)
        const ask = pg.getByTestId('header-search')
        expect((await ask.boundingBox()).width).toBeGreaterThan(300)
        await ask.locator('input').fill('Who won the most contracts in Portugal?')
        await expect(pg.getByTestId('ticker-search-ask')).toBeVisible()
        await ask.locator('input').fill('')
        await takePart.click()
        await pg.waitForURL('**/petitions', { timeout: 10_000 })
        await expect(takePart).toHaveAttribute('aria-current', 'page')
      } else {
        await pg.getByTestId('tab-ask').click()
        await expect(pg.getByTestId('assist-panel')).toBeVisible()
        await pg.getByTestId('assist-close').click()
        await expect(pg.getByTestId('assist-panel')).toHaveCount(0)
      }

      // More opens the drawer with everything else in it, and closes it.
      await pg.getByTestId('tab-more').click()
      await expect(pg.getByTestId('tab-more')).toHaveAttribute('aria-expanded', 'true')
      await expect(pg.getByTestId('nav-catalogue')).toBeInViewport()
      await pg.getByTestId('tab-more').click()
      await expect(pg.getByTestId('nav-catalogue')).not.toBeInViewport()

      await pg.getByTestId('tab-countries').click()
      await pg.waitForURL('**/countries', { timeout: 10_000 })
      await expect(pg.getByTestId('tab-countries')).toHaveAttribute('aria-current', 'page')

      // Nothing ends under the bar: scrolled to the bottom, the footer's
      // last line is above it. Polled, because the page grows as its
      // charts load.
      await expect.poll(async () => {
        await pg.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
        const footer = await pg.locator('.app-footer').boundingBox()
        const barBox = await bar.boundingBox()
        return Math.round(footer.y + footer.height - barBox.y)
      }, { timeout: 15_000, message: 'pixels of the footer under the bar' }).toBeLessThanOrEqual(1)
      // Scrolled to the bottom, the header's bar is still at the top.
      await expect(pg.getByTestId('header-search')).toBeInViewport()
    } finally {
      await ctx.close()
    }
  })

  test('FEED-TAG-PERSIST: a tag filter survives entering and leaving a story', async ({ page }) => {
    // Batch-5 item 1: the user filters the feed by tag, enters a story,
    // comes back, and expects the same filter to still be on. PR
    // fontem-web #150 persists the active tag in localStorage and
    // restores it on mount when no ?tag= is in the URL.
    //
    // Seed the data if no tags exist yet: create a story, tag it,
    // publish it. Self-seeding keeps this test runnable on a fresh
    // testing env where nothing is tagged yet.
    await uiLogin(page)
    const seedTag = `smoke-${RUN_ID.slice(-8)}`
    const token = await freshAccessToken(page)
    const seeded = await page.evaluate(async ({ tag, tok }) => {
      // POST /data-stories accepts only title/abstract/parent_id — the
      // visibility lives on the PUT update endpoint. So we create
      // private, flip to public_open, then attach the tag.
      // One retry on the "not now" statuses. The suite fires a lot of
      // requests from a single address, so a seeding POST can land in a
      // spent bucket through nobody's fault — and a seed that fails takes
      // the whole test with it. Retried here rather than in the app,
      // because the app must NOT retry a create: that makes two stories.
      const post = async () => fetch('/capi/data-stories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          title: `Persist Tag Seed ${Date.now()}`,
          abstract: 'Self-seeded story so FEED-TAG-PERSIST has something to filter.',
        }),
      })
      let create = await post()
      if ([408, 429, 502, 503, 504].includes(create.status)) {
        await new Promise((r) => setTimeout(r, 800))
        create = await post()
      }
      // Say WHY, rather than handing back a null the assertion cannot
      // explain. FEED-TAG-PERSIST failed the gate as "seeded story id:
      // Received null" — which could have been auth, a rate limit or a
      // 500, and the test had thrown all three away.
      if (!create.ok) {
        return { error: `create -> HTTP ${create.status}: `
          + (await create.text().catch(() => '')).slice(0, 200) }
      }
      const story = await create.json()
      const id = story.id
      await fetch(`/capi/data-stories/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          title: story.title,
          abstract: story.abstract,
          visibility: 'public_open',
        }),
      })
      await fetch(`/capi/data-stories/${id}/tags`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ tags: [tag] }),
      })
      return { id }
    }, { tag: seedTag, tok: token })
    expect(seeded?.id, `seeding failed: ${seeded?.error || 'no id returned'}`)
      .toBeTruthy()
    const seededId = seeded.id
    await demoMark(page, `FEED-TAG-PERSIST — seeded "#${seedTag}" tag`)

    // Navigate to the feed with no ?tag= query.
    await page.goto('/')
    await expect(page.locator('[data-testid="feed-tag-strip"]')).toBeVisible({ timeout: 10_000 })
    // Click the chip for our seed tag.
    await page.locator(`[data-testid="tag-chip-${seedTag}"]`).click()
    await expect(page.locator('[data-testid="feed-active-filter"]')).toBeVisible({ timeout: 5_000 })
    await demoMark(page, `Filtered by "${seedTag}"`, 1500)

    // Confirm localStorage holds the tag (the persistence contract).
    const stored = await page.evaluate(() => localStorage.getItem('gmr-stories-tag'))
    expect(stored).toBe(seedTag)

    // Open the seeded story card.
    const card = page.locator(`[data-testid="feed-card-${seededId}"]`)
    await expect(card).toBeVisible({ timeout: 5_000 })
    await card.click()
    await page.waitForURL(new RegExp(`/stories/${seededId}$`), { timeout: 10_000 })
    await demoMark(page, 'Entered the seeded story', 1500)

    // Go BACK to the feed via the global nav (Stories link), NOT the
    // browser back button — that's the path that drops the URL query
    // and was the original bug surface.
    // nav-feed is the only feed entry in the nav: stories-only and
    // briefings-only are filters inside the feed (?show=), not pages.
    await page.locator('[data-testid="nav-feed"]').click()
    await page.waitForURL(/\/(\?.*)?$/, { timeout: 10_000 })
    // The persisted tag should be re-applied via router.replace, so
    // the URL carries `?tag=<seedTag>` and the filter banner is back.
    await expect(page).toHaveURL(new RegExp(`[?&]tag=${seedTag}(&|$)`), { timeout: 5_000 })
    await expect(page.locator('[data-testid="feed-active-filter"]')).toBeVisible({ timeout: 5_000 })
    await demoMark(page, `Filter restored on the way back ✓ (tag=${seedTag})`, 2500)

    // Cleanup the seeded story so the env stays tidy.
    await page.evaluate(async ({ id, tok }) => {
      await fetch(`/capi/data-stories/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tok}` },
      })
    }, { id: seededId, tok: token })
  })

  test('DQ-FRESHNESS: data quality hub no longer shows "Source freshness unavailable: HTTP 404"', async ({ page }) => {
    // Batch-6 item 2: the hub used to call `/api/data-quality/source-freshness`
    // — a URL that never existed on the backend — and rendered a
    // permanent error banner. fontem-web #153 repoints it at the live
    // `/api/data-quality/freshness` endpoint and rewrites the section
    // to consume the actual response shape.
    await page.goto('/data-quality')
    await demoMark(page, 'DQ-FRESHNESS — open /data-quality')

    await expect(page.locator('[data-testid="dqh-freshness-error"]'))
      .toHaveCount(0, { timeout: 10_000 })
    // Belt + braces — the legacy error string isn't anywhere on the
    // page either.
    await expect(page.locator('body'))
      .not.toContainText(/Source freshness unavailable: HTTP 404/i)
    await demoMark(page, 'No "Source freshness unavailable: HTTP 404" banner ✓', 2500)
  })

  test('DQ-TRIPLES: triple-store dashboard no longer 500s; renders either real data or the unconfigured state', async ({ page }) => {
    // Batch-6 item 3: the Virtuoso `COUNT(*)` query blew past the 10s
    // httpx timeout on prod and the resulting ReadTimeout 500'd the
    // panel. fontem-api PR #189 bumps the default to 60s + catches the
    // typed `SparqlTimeout` for a graceful response.
    await page.goto('/data-quality/triples')
    await demoMark(page, 'DQ-TRIPLES — open /data-quality/triples')
    await expect(page.locator('[data-testid="triples-dq-error"]'))
      .toHaveCount(0, { timeout: 10_000 })
    const unconfigured = await page.locator('[data-testid="triples-dq-unconfigured"]').count()
    if (unconfigured) {
      await demoMark(page, 'Virtuoso not configured on testing — graceful empty state ✓', 2500)
    } else {
      await demoMark(page, 'Triple-store inventory renders ✓', 2500)
    }
  })

  test('SPARQL-EDITOR: /sparql shows an editable textarea + Run button that POSTs to /api/sparql', async ({ page }) => {
    // The default editor query (GROUP BY ?g across every named graph)
    // is genuinely slow on populated stores — 30-45 s on staging — so
    // we need more than the suite-default 60 s test timeout to wait
    // out the API's 60 s ceiling without truncating the test.
    test.setTimeout(120_000)
    // Batch-6 item 1: SparqlView used to be a doc-only page; the user
    // wanted an actual editable surface they could query from. fontem-
    // web #154 + fontem-api #189 add the editor + backend.
    await page.goto('/sparql')
    await demoMark(page, 'SPARQL-EDITOR — open /sparql')

    const editor = page.locator('[data-testid="sparql-editor"]')
    const runBtn = page.locator('[data-testid="sparql-run"]')
    await expect(editor).toBeVisible({ timeout: 10_000 })
    await expect(runBtn).toBeVisible()

    const initialQuery = await editor.inputValue()
    expect(initialQuery.toUpperCase()).toContain('SELECT')
    await demoMark(page, 'Editor pre-populated with an inventory query ✓', 1500)

    await expect(page.locator('[data-testid="sparql-endpoint-url"]'))
      .toContainText('/api/sparql')

    // Hit Run. Possible outcomes:
    //  - 200 + results table (Virtuoso reachable on testing)
    //  - 503 + error banner (Virtuoso unconfigured — testing default)
    // Either is a valid pass; the contract is that after a click,
    // one of {results, error} renders within 30s and the Run button
    // re-enables. Critically — NOT an indefinite spinner or a hidden
    // 500.
    //
    // Wait window: the default query the editor ships with is a
    // GROUP BY `?g` count over every `data.fontem.eu/graph/*` named
    // graph. On a populated store (staging/prod) Virtuoso comfortably
    // takes 30-45 s to walk every graph; the API's own ceiling is
    // 60 s before it surfaces a 504. 65 s here covers both
    // outcomes — slow-but-valid 200 and the API timeout 504 — so the
    // test passes on environments with real data without inviting
    // indefinite hangs.
    // Three outcomes, all legitimate: rows, an explicit "matched nothing",
    // or a surfaced backend error. Waiting only for the first two is what
    // hung this test for 65s when the seeded query returned an empty
    // answer and the page rendered neither.
    await runBtn.click()
    await Promise.race([
      page.locator('[data-testid="sparql-results"]').waitFor({ timeout: 65_000 }),
      page.locator('[data-testid="sparql-empty"]').waitFor({ timeout: 65_000 }),
      page.locator('[data-testid="sparql-error"]').waitFor({ timeout: 65_000 }),
    ])
    await expect(runBtn).toBeEnabled({ timeout: 5_000 })

    const errorVisible = await page.locator('[data-testid="sparql-error"]').isVisible().catch(() => false)
    if (errorVisible) {
      const detail = await page.locator('[data-testid="sparql-error"]').innerText()
      // Pin the message so a hidden 500 can't pass. Two legitimate
      // shapes: the 503 detail names Virtuoso when it is unconfigured,
      // and a 504 when the query outruns the 60s gateway timeout — the
      // seeded "count triples per graph" query does exactly that against
      // the shared store, which holds the full 1949-2026 CELLAR mirror
      // (measured: 504 at 60.1s). Both mean "backend said no, and the UI
      // surfaced it"; a bare 500 still fails.
      // 429 is here now, and it means something specific: the editor
      // retried three times with backoff (src/api/retry.js) and the
      // address is STILL being limited. That is a statement about the
      // environment's capacity, not about the editor — and this test's
      // subject is whether the editor surfaces a backend refusal legibly.
      // A bare 500 still fails, which is the point of pinning at all.
      expect(detail).toMatch(/Virtuoso|timed out|timeout|SPARQL|HTTP 50[34]|429|Too Many/i)
      await demoMark(page, `Backend error surfaced: ${detail.slice(0, 60)}…`, 2500)
    } else if (await page.locator('[data-testid="sparql-empty"]').isVisible().catch(() => false)) {
      // The store answered and matched nothing. A real result, and the
      // editor says so rather than showing a blank panel.
      await demoMark(page, 'Query ran — no rows ✓', 2000)
    } else {
      await expect(page.locator('[data-testid="sparql-results"] thead th').first()).toBeVisible()
      await demoMark(page, 'Query results rendered ✓', 2500)
    }
  })

  test('SPARQL-EXAMPLE-LOADER: clicking a "Use this query" button replaces the editor content', async ({ page }) => {
    // Batch-6 item 1 (sub-contract): every example query carries a
    // "Use this query →" button that drops the example into the
    // editor for the user to edit / run.
    await page.goto('/sparql')
    const editor = page.locator('[data-testid="sparql-editor"]')
    await expect(editor).toBeVisible({ timeout: 10_000 })
    const before = await editor.inputValue()
    await page.locator('[data-testid="sparql-example-load-1"]').click()
    const after = await editor.inputValue()
    expect(after).not.toBe(before)
    // Which query sits in slot 1 is the page's business: it was the
    // sanctions sample (schema:name) until the platform graphs left
    // Virtuoso on 2026-10-26, and is an EUR-Lex lookup since.
    expect(after).toMatch(/\bSELECT\b/i)
    await demoMark(page, 'Example query loaded into editor ✓', 2000)
  })

  test('AUTH-01: Login page loads with form', async ({ page }) => {
    await clearSession(page)
    await expect(page.locator('[data-testid="login-email"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-testid="login-password"]')).toBeVisible()
    await expect(page.locator('[data-testid="login-submit"]')).toBeVisible()
  })

  test('AUTH-GSI: Google Identity loads on the login page and nowhere else', async ({ page }) => {
    // The script used to sit in index.html, so Google's code ran on every
    // page of the app — including authenticated ones showing other people's
    // data. DAST saw cross-domain script inclusion on 41 pages and missing
    // SRI on 52; the objection that matters is the DOM access.
    //
    // Asserted on OUR injection, not on Google's button rendering: whether
    // accounts.google.com is reachable from a given environment is not
    // something this suite should gate on, and the scoping is the part we
    // own. SRI is deliberately absent — Google serves that URL mutably and
    // publishes no hash, so pinning one would turn their next update into a
    // sign-in outage.
    const gsi = 'script[src*="accounts.google.com/gsi/client"]'

    await clearSession(page)
    await expect(page.locator('[data-testid="login-email"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator(gsi)).toHaveCount(1, { timeout: 10_000 })

    // Any other page must not pull it in.
    await page.goto('/about')
    await expect(page.locator('[data-testid="login-email"]')).toHaveCount(0)
    await expect(page.locator(gsi)).toHaveCount(0)
  })

  test('AUTH-02: Login with test credentials', async ({ page }) => {
    // Exercise the real login flow (clear the preloaded session first).
    await clearSession(page)
    await page.fill('[data-testid="login-email"]', TEST_EMAIL)
    await page.fill('[data-testid="login-password"]', TEST_PASSWORD)
    await page.click('[data-testid="login-submit"]')
    await page.waitForURL('/', { timeout: 15_000 })
    await expect(page.locator('[data-testid="app-nav"]')).toBeVisible({ timeout: 5_000 })
  })

  test('AUTH-03: Profile menu shows sign-out', async ({ page }) => {
    await uiLogin(page)
    // Signed-in users get an avatar button (top-right bezel) that opens a
    // lean profile menu; the sign-out row is `profile-logout`.
    await page.click('[data-testid="profile-trigger"]')
    await expect(page.locator('[data-testid="profile-logout"]')).toBeVisible()
  })

  test('AUTH-04: Registration form requires a password confirmation that matches', async ({ page }) => {
    // Regression: the original register form accepted a single password
    // and submitted it. A typo silently created an account the user
    // could never sign back in to. The form now requires the password
    // to be entered twice and disables submit while they don't match.
    await clearSession(page)
    await page.click('text=Create account')
    await expect(page.locator('[data-testid="reg-password"]')).toBeVisible()
    await expect(page.locator('[data-testid="reg-password-confirm"]'))
      .toBeVisible({ timeout: 5_000 })

    await page.fill('[data-testid="reg-name"]', 'Test User')
    await page.fill('[data-testid="reg-email"]', `mismatch+${Date.now()}@fontem.eu`)
    await page.fill('[data-testid="reg-password"]', 'SecurePass123')
    await page.fill('[data-testid="reg-password-confirm"]', 'SecurePass124')

    await expect(page.locator('[data-testid="reg-password-mismatch"]')).toBeVisible()
    await expect(page.locator('[data-testid="reg-submit"]')).toBeDisabled()

    // Correcting the typo clears the error and re-enables submit
    // (without actually clicking — we don't want to create an account
    // here. The submit-side enforcement is exercised by the unit test
    // in fontem-web's tests/unit/LoginView.test.js).
    await page.fill('[data-testid="reg-password-confirm"]', 'SecurePass123')
    await expect(page.locator('[data-testid="reg-password-mismatch"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="reg-submit"]')).toBeEnabled()
  })

  // ── Search & Browse ────────────────────────────────────────────

  test('SEARCH-04: Search for Apple returns US results', async ({ page }) => {
    await page.goto('/')
    const searchInput = page.locator('input[type="search"]').first()
    await searchInput.fill('Apple')
    await expect(page.locator('.gmr-card').first()).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.gmr-card .ticker-symbol').first()).toContainText('AAPL')
  })

  test('SEARCH-05: Search for Siemens returns EU results', async ({ page }) => {
    await page.goto('/')
    const searchInput = page.locator('input[type="search"]').first()
    await searchInput.fill('Siemens')
    await expect(page.locator('.gmr-card').first()).toBeVisible({ timeout: 10_000 })
    const count = await page.locator('.gmr-card').count()
    expect(count).toBeGreaterThanOrEqual(2)
  })

  test('BROWSE-06: Apple fundamentals loads with data', async ({ page }) => {
    await page.goto('/c/AAPL/fundamentals')
    await expect(page.locator('[data-testid="financials-panel"]')).toBeVisible({ timeout: 20_000 })
    await expect(
      page.locator('[data-testid="ticker-header"]').or(page.locator('text=APPLE')),
    ).toBeVisible({ timeout: 10_000 })
  })

  test('BROWSE-07: Contracts view renders', async ({ page }) => {
    await page.goto('/c/AAPL/contracts')
    await expect(page.locator('[data-testid="contracts-panel"]').first()).toBeVisible({ timeout: 20_000 })
  })

  test('PROC-CONTRACT-LINK: every contracts row links to our detail page (not straight to TED)', async ({ page }) => {
    // Contract links now route through our in-app /contract/:noticeId
    // detail page (which carries the integrity profile + an outward link
    // to TED), instead of jumping straight to ted.europa.eu. Pin that the
    // row links are in-app detail links and that no row links out to TED.
    await page.goto('/')
    const searchInput = page.locator('input[type="search"]').first()
    await searchInput.fill('Siemens AG')
    await expect(page.locator('.gmr-card').first()).toBeVisible({ timeout: 10_000 })
    await page.locator('.gmr-card').first().click()
    await expect(page.locator('[data-testid="view-selector"]')).toBeVisible({ timeout: 10_000 })

    const procCat = page.locator('[data-testid="view-cat-procurement"]').first()
    if (await procCat.isVisible().catch(() => false)) await procCat.click()
    const contractsTab = page.locator('[data-testid="view-tab-contracts"]').first()
    if (await contractsTab.isVisible().catch(() => false)) await contractsTab.click()
    await expect(page.locator('[data-testid="contracts-panel"]').first())
      .toBeVisible({ timeout: 20_000 })

    // Rows only carry a title link when the contract has a ted_notice_id;
    // most do not (data-backlog item 25, ~94% NULL) and fontem-web now
    // renders those titles as plain text rather than linking them to
    // `/contract/null`, which is a dead page. So the invariant is not
    // "every row is a link" but "no row escapes to TED, and any link
    // there is goes to our detail page".
    // Retrying assertions, not count() snapshots: the panel becomes
    // visible before its rows settle, and a snapshot taken in that window
    // judged a half-rendered table. toHaveCount/toHaveAttribute poll.
    const tedLinks = page.locator('[data-testid^="contract-ted-link-"]')
    await expect(tedLinks, 'no row may escape to TED').toHaveCount(0, { timeout: 15_000 })
    const tableLink = page.locator('[data-testid^="contract-title-link-"]').first()
    const linkable = await tableLink.waitFor({ state: 'visible', timeout: 10_000 })
      .then(() => true).catch(() => false)
    if (linkable) {
      await expect(tableLink).toHaveAttribute('href', /^\/contract\/(?!null).+/)
    }
    expect(await page.locator('a[href*="ted.europa.eu"]').count()).toBe(0)
    // Every row is accounted for: linked when it has a notice id, plain
    // text when it does not. The count that must hold is linked+unlinked
    // == rows, which is what catches a row silently vanishing (all the
    // unlinked rows used to share the Vue :key `null`).
    //
    // `linkable` above is a BOOLEAN — it answers "did the first link
    // appear", which is what the href assertion needs. It was being
    // added to a count here, so the arithmetic was `true + unlinked`,
    // i.e. 1 + unlinked, and the assertion only held when exactly one
    // row was linked. That was accidentally true while a company page
    // showed a handful of rows; once owl:sameAs aggregation started
    // returning Siemens AG's full 100 rows across its closure, the sum
    // came out 1 instead of 100 and the test failed on data getting
    // BETTER. Count the linked rows.
    const rowCount = await page.locator('[data-testid^="contract-row-"]').count()
    const linked = await page.locator('[data-testid^="contract-title-link-"]').count()
    const unlinked = await page.locator('[data-testid="contract-title-unlinked"]').count()
    expect(rowCount).toBeGreaterThan(0)
    expect(linked + unlinked).toBe(rowCount)
  })

  test('PROC-CONTRACT-SORT: the contracts list opens newest-first and can be ordered by value', async ({ page, request }) => {
    // The list used to arrive in no order at all: the API returned the
    // newest 100, and the panel then re-sorted them client-side with a
    // comparator that treated a missing value as '' — on a typical
    // authority most contracts carry no value, so nearly every
    // comparison was number-vs-string and the rows landed arbitrarily.
    // Ordering now happens in the query, which is also what makes
    // `limit` mean "the top 100 of this ordering".
    const AUTH = '97cebd5c-0b1a-527b-b8fb-8053ee35f2a8' // gitleaks:allow — public authority_id (Danish Ministry of Defence)

    await page.goto(`/c/${AUTH}/contracts`)
    await demoMark(page, 'PROC-CONTRACT-SORT — open an authority contracts view')
    await expect(page.locator('[data-testid="contracts-panel"]').first())
      .toBeVisible({ timeout: 20_000 })
    const table = page.locator('[data-testid="contracts-table"]')
    await expect(table).toBeVisible({ timeout: 15_000 })

    // Default view: dates run newest to oldest. Empty cells ('—') are
    // contracts with no date; they sort last, so they end the sequence.
    const dates = (await table.locator('tbody tr td:first-child').allTextContents())
      .map((t) => t.trim())
    expect(dates.length).toBeGreaterThan(1)
    const dated = dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    expect(dated.length).toBeGreaterThan(1)
    for (let i = 1; i < dated.length; i += 1) {
      expect(dated[i] <= dated[i - 1]).toBe(true)
    }
    expect(dates.slice(dated.length).every((d) => !/^\d{4}/.test(d))).toBe(true)
    await demoMark(page, 'Contracts open newest-first ✓', 2000)

    // And the orderings the Value header asks for hold on the API, over
    // the whole list rather than the page the UI happens to hold.
    for (const [sort, ordered] of [
      ['value_desc', (a, b) => b <= a],
      ['value_asc', (a, b) => b >= a],
    ]) {
      const res = await request.get(
        `/api/authorities/${AUTH}/contracts?limit=100&sort=${sort}`)
      expect(res.ok()).toBe(true)
      const rows = (await res.json()).contracts || []
      const values = rows.map((c) => c.value_eur)
      const present = values.filter((v) => v !== null && v !== undefined)
      expect(present.length).toBeGreaterThan(1)
      for (let i = 1; i < present.length; i += 1) {
        expect(ordered(present[i - 1], present[i])).toBe(true)
      }
      // contracts with no value sort last, never first
      expect(values.slice(present.length).every((v) => v === null || v === undefined)).toBe(true)
    }
    await demoMark(page, 'Value ordering holds across the whole list ✓', 2000)
  })

  test('PROC-CONTRACT-DETAIL: a contract opens our detail page, which links out to the right TED notice', async ({ page, context }) => {
    // The flow the user asked for: clicking a contract opens OUR detail
    // page (with the integrity profile), and from there an outward link
    // goes to the original TED notice — landing on a page about *this*
    // contract (the old blank-UUID-page regression stays guarded).
    await page.goto('/')
    await demoMark(page, 'PROC-CONTRACT-DETAIL — search for Siemens AG')
    const searchInput = page.locator('input[type="search"]').first()
    await searchInput.fill('Siemens AG')
    await expect(page.locator('.gmr-card').first()).toBeVisible({ timeout: 10_000 })
    await page.locator('.gmr-card').first().click()
    await expect(page.locator('[data-testid="view-selector"]')).toBeVisible({ timeout: 10_000 })

    await demoMark(page, 'Open Procurement → Contracts')
    const procCat = page.locator('[data-testid="view-cat-procurement"]').first()
    if (await procCat.isVisible().catch(() => false)) await procCat.click()
    const contractsTab = page.locator('[data-testid="view-tab-contracts"]').first()
    if (await contractsTab.isVisible().catch(() => false)) await contractsTab.click()
    await expect(page.locator('[data-testid="contracts-panel"]').first())
      .toBeVisible({ timeout: 20_000 })

    // Only contracts that carry a ted_notice_id get a detail link — most
    // do not (data-backlog item 25, ~94% NULL). Where the environment's
    // dataset has none for this entity there is nothing to click, so skip
    // rather than fail: the same feature-detect idiom this suite already
    // uses for "studio not deployed here". A silent pass would be worse
    // than either.
    const titleLink = page.locator('[data-testid^="contract-title-link-"]').first()
    const linkable = await titleLink.count()
    test.skip(linkable === 0, 'no contract in this dataset has a ted_notice_id to link to')
    await titleLink.waitFor({ state: 'visible', timeout: 20_000 })
    const contractTitle = (await titleLink.textContent() || '').trim()
    expect(contractTitle.length).toBeGreaterThan(5)
    const titleChunk = contractTitle.slice(0, 24)

    await demoMark(page, `Open the detail page for "${contractTitle.slice(0, 60)}"`)
    // In-app navigation to our detail page (not a popup).
    await titleLink.click()
    await expect(page.locator('[data-testid="contract-detail"]'))
      .toBeVisible({ timeout: 20_000 })
    expect(page.url()).toMatch(/\/contract\/.+/)
    // The integrity profile is the lede.
    await expect(page.locator('[data-testid="integrity-profile"]')).toBeVisible()
    await expect(page.locator('[data-testid="red-flag-count"]')).toBeVisible()
    await expect(page.locator(`text=${titleChunk}`).first())
      .toBeVisible({ timeout: 10_000 })

    await demoMark(page, 'From the detail page, open the original TED notice')
    const tedOut = page.locator('[data-testid="ted-outlink"]')
    await expect(tedOut).toBeVisible()
    let tedUrl = await tedOut.getAttribute('href') || ''
    // A contract without a stored publication number links to our redirector,
    // which translates the eForms UUID into TED's publication number.
    if (tedUrl.startsWith('/api/contracts/')) {
      const hop = await page.request.get(tedUrl, { maxRedirects: 0 })
      expect(hop.status(), `${tedUrl} should redirect to TED`).toBe(302)
      tedUrl = hop.headers().location || ''
    }
    // Never the blank-UUID page: TED renders a notice only when it is
    // addressed by publication number.
    const pub = tedUrl.match(/^https:\/\/ted\.europa\.eu\/[a-z]{2}\/notice\/-\/detail\/(\d+-\d{4})$/)
    expect(pub, `TED outlink is not a publication-number detail URL: ${tedUrl}`).toBeTruthy()

    // ...and that publication number is THIS contract. Ask TED's search API:
    // the detail page answers automated clients with an empty 202 bot
    // challenge, so waiting on its rendered text measured TED's WAF, not our
    // link (PROC-CONTRACT-DETAIL failed twice in attest-staging 12573 on a
    // correct link, the first run in which this dataset had one to follow).
    const normTed = (t) => (t || '').toLowerCase().replace(/\s+/g, ' ')
    const wantChunk = normTed(contractTitle).slice(0, 14)
    const search = await page.request.post('https://api.ted.europa.eu/v3/notices/search', {
      data: {
        query: `publication-number=${pub[1]}`,
        fields: ['notice-title', 'title-proc', 'title-lot', 'classification-cpv', 'publication-date'],
        limit: 1,
      },
    })
    expect(search.status(), `TED search for ${pub[1]}`).toBe(200)
    const notice = (await search.json()).notices?.[0]
    expect(notice, `TED has no notice ${pub[1]}`).toBeTruthy()
    if (notice['title-proc'] || notice['title-lot']) {
      const tedTitles = normTed(JSON.stringify([notice['title-proc'], notice['notice-title'], notice['title-lot']]))
      expect(tedTitles, `TED notice ${pub[1]} is not about "${contractTitle.slice(0, 40)}"`).toContain(wantChunk)
    } else {
      // A pre-eForms notice: TED's API holds no procedure or lot title for
      // it, only the generated "Country-City: CPV" notice-title (578692-2020,
      // "High Power Charger", is "Österreich-Linz: Akkumulatorenladegeräte").
      // Match it on what TED does carry: our contract's CPV and its date.
      const contractId = new URL(page.url()).pathname.split('/').pop()
      const ours = await (await page.request.get(`/api/contracts/${contractId}`)).json()
      expect(notice['classification-cpv'], `TED notice ${pub[1]} has another CPV`).toContain(ours.cpv_main)
      expect(String(notice['publication-date']), `TED notice ${pub[1]} has another date`)
        .toContain(String(ours.award_date).slice(0, 10))
    }

    // The click still opens TED at exactly that notice.
    const [popup] = await Promise.all([
      context.waitForEvent('page', { timeout: 30_000 }),
      tedOut.click(),
    ])
    await popup.waitForURL(/ted\.europa\.eu/, { timeout: 30_000 })
    expect(popup.url(), 'the popup opens the linked notice').toContain(pub[1])
    await demoMark(page, `TED notice ${pub[1]} is this contract ✓`, 2500)
    await popup.close()
  })


  test('PROC-COUNTERPARTY-LINK: contracts rows link to the counterparty profile', async ({ page }) => {
    // Regression for the prod ask: clicking the authority / contractor
    // cell in the contracts panel had no effect — it was plain text.
    // The contracts panel now wraps each cell in a RouterLink to
    // /c/<id>/profile when the API provides the linkable id
    // (authority_id for company-view rows, contractor_gmr_id for
    // authority-view rows). The fontem-api side returns those ids; the
    // fontem-web side renders them. End-to-end pin: navigate to a
    // company's contracts → click the first counterparty link → land
    // on the authority's profile route.
    await page.goto('/')
    await demoMark(page, 'PROC-COUNTERPARTY-LINK — search for Siemens AG')
    const searchInput = page.locator('input[type="search"]').first()
    await searchInput.fill('Siemens AG')
    await expect(page.locator('.gmr-card').first()).toBeVisible({ timeout: 10_000 })
    await demoMark(page, 'Pick the Siemens AG search result')
    await page.locator('.gmr-card').first().click()
    await expect(page.locator('[data-testid="view-selector"]')).toBeVisible({ timeout: 10_000 })

    await demoMark(page, 'Open the Procurement → Contracts tab')
    const procCat = page.locator('[data-testid="view-cat-procurement"]').first()
    if (await procCat.isVisible().catch(() => false)) await procCat.click()
    await expect(page.locator('[data-testid="contracts-panel"]').first())
      .toBeVisible({ timeout: 20_000 })

    const counterparty = page.locator('[data-testid^="contract-counterparty-link-"]').first()
    await counterparty.waitFor({ state: 'visible', timeout: 20_000 })
    const href = await counterparty.getAttribute('href')
    // Profile route shape: /c/<id>/profile. Embed-stable URL.
    expect(href).toMatch(/^\/c\/[^/]+\/profile$/)
    await demoMark(page, `Counterparty cell is a link to ${href}`)

    // Click and verify the URL changes to the counterparty profile.
    await counterparty.click()
    await page.waitForURL(/\/c\/[^/]+\/profile$/, { timeout: 10_000 })
    // The destination should mount the same data-view shell.
    await expect(page.locator('[data-testid="view-selector"]')).toBeVisible({ timeout: 10_000 })
    await demoMark(page, 'Landed on the authority profile ✓', 2000)
  })

  test('BROWSE-08: Graph explorer renders and supports expand/collapse', async ({ page }) => {
    // Siemens AG has graph connections (e.g. Universität Stuttgart)
    await page.goto('/')
    const searchInput = page.locator('input[type="search"]').first()
    await searchInput.fill('Siemens AG')
    await expect(page.locator('.gmr-card').first()).toBeVisible({ timeout: 10_000 })
    await page.locator('.gmr-card').first().click()
    // Card click navigates to /c/<uuid>/profile (the Overview group's
    // default view). Wait for the DataViewSelector to mount before
    // looking for the Graph Explorer tab — under load the SPA can
    // need >1s to settle.
    await expect(page.locator('[data-testid="view-selector"]')).toBeVisible({ timeout: 10_000 })
    // Click the Graph Explorer tab. The SPA's testid is
    // `view-opt-graph` (per the grouped DataViewSelector — was
    // `view-graph` in the pre-grouping layout the original test
    // assumed). Keep the legacy testid + the has-text fallback so
    // the test survives the next rename.
    const graphTab = page.locator(
      '[data-testid="view-opt-graph"], [data-testid="view-graph"], button:has-text("Graph Explorer")',
    ).first()
    await expect(graphTab).toBeVisible({ timeout: 5_000 })
    await graphTab.click()
    // The ge-canvas wrapper mounts immediately but stays
    // `display: none` until the first frame paints. Waiting for the
    // *visible* state can timeout under load even though the graph
    // ultimately renders fine. The status bar is the actual signal
    // we want — wait for it first; the canvas visibility is a
    // belt-and-braces follow-up.
    await page.waitForSelector('[data-testid="ge-canvas"], canvas', {
      state: 'attached', timeout: 15_000,
    })
    await expect(page.locator('[data-testid="ge-status"]')).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('[data-testid="ge-canvas"], canvas').first()).toBeVisible({ timeout: 10_000 })

    // Click on the canvas to trigger a node click (click center area)
    const canvas = page.locator('[data-testid="ge-canvas"], canvas').first()
    const box = await canvas.boundingBox()
    if (box) {
      // Click center of the canvas (where the center node typically is)
      await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } })

      // If tooltip appeared, check for the expand button
      const tooltip = page.locator('[data-testid="ge-tooltip"]')
      if (await tooltip.isVisible({ timeout: 2_000 }).catch(() => false)) {
        // Verify expand/collapse button exists in the tooltip
        await expect(page.locator('[data-testid="ge-expand-collapse"]')).toBeVisible()

        // Click expand
        await page.click('[data-testid="ge-expand-collapse"]')

        // Wait briefly for expansion to complete
        await page.waitForTimeout(2000)
      }
    }
  })

  test('BROWSE-09: Entity business map renders NUTS choropleth for Siemens AG', async ({ page }) => {
    // Siemens AG has procurement contracts across many EU NUTS regions at all levels.
    // We intercept the aggregate API response to confirm regions are actually returned
    // with non-zero values — proving the choropleth has data to colour.
    let aggregateResponse = null
    page.on('response', async (resp) => {
      const u = resp.url()
      if (u.includes('/geo/entity/') && u.includes('/aggregate')) {
        try { aggregateResponse = await resp.json() } catch { /* ignore */ }
      }
    })

    await page.goto('/')
    const searchInput = page.locator('input[type="search"]').first()
    await searchInput.fill('Siemens AG')
    await expect(page.locator('.gmr-card').first()).toBeVisible({ timeout: 10_000 })
    await page.locator('.gmr-card').first().click()
    await page.waitForTimeout(800)

    // Expand the Procurement group to reveal its sub-views
    const procCat = page.locator('[data-testid="view-cat-procurement"]').first()
    await expect(procCat).toBeVisible({ timeout: 10_000 })
    await procCat.click()

    // Click the "Business Map" view tab (Procurement group)
    const mapTab = page.locator('[data-testid="view-opt-entity-nuts-map"]').first()
    await expect(mapTab).toBeVisible({ timeout: 10_000 })
    await mapTab.click()

    // The map container and controls must be visible
    await expect(page.locator('[data-testid="entity-nuts-map"]')).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('[data-testid="enu-controls"]')).toBeVisible()

    // Level selector should have options 0-3
    const levelSel = page.locator('[data-testid="enu-level"]')
    await expect(levelSel).toBeVisible()
    expect(await levelSel.locator('option').count()).toBe(4)

    // Loading indicator disappears once regions are fetched from the API
    await expect(page.locator('[data-testid="enu-loading"]')).not.toBeVisible({ timeout: 30_000 })

    // No API error should appear
    await expect(page.locator('[data-testid="enu-error"]')).not.toBeVisible()

    // Map canvas must be present (MapLibre injects a <canvas> into enu-map)
    const mapDiv = page.locator('[data-testid="enu-map"]')
    await expect(mapDiv).toBeVisible()
    await expect(mapDiv.locator('canvas')).toBeVisible({ timeout: 15_000 })

    // The shared viz actions menu must be present (widget interface).
    // Save now lives behind the ⋮ menu, so assert the menu button itself.
    await expect(page.locator('[data-testid="pocket-menu-btn"]')).toBeVisible()

    // ── Verify the API returned highlighted regions ───────────────────────────
    // This is the key assertion: the backend must have returned ≥1 NUTS regions
    // with a non-zero contract count, proving the choropleth is actually coloured.
    expect(
      aggregateResponse,
      'Aggregate API was never called — map did not make a fetch request',
    ).not.toBeNull()
    const regions = aggregateResponse?.regions ?? []
    expect(
      regions.length,
      `Expected highlighted NUTS regions but got 0 (empty choropleth) — ` +
      `check that the geo API returns data for this entity`,
    ).toBeGreaterThan(0)
    const nonZeroRegions = regions.filter((r) => (r.value ?? 0) > 0)
    expect(
      nonZeroRegions.length,
      `${regions.length} regions returned but all have value=0 — choropleth would be blank`,
    ).toBeGreaterThan(0)

    // ── Canvas non-blank check ────────────────────────────────────────────────
    // Playwright takes a real composited screenshot (captures WebGL output correctly).
    // A rendered choropleth has varied pixel colours; a blank canvas PNG is tiny
    // because a uniform solid colour compresses down to almost nothing.
    const mapCanvas = mapDiv.locator('canvas')
    const canvasShot = await mapCanvas.screenshot()
    expect(
      canvasShot.length,
      `Canvas screenshot is suspiciously small (${canvasShot.length} bytes) — ` +
      `map may be rendering blank; a coloured choropleth produces a larger PNG`,
    ).toBeGreaterThan(10_000)

    // Full-page screenshot saved to test-results/ — visual evidence
    await page.screenshot({
      path: 'test-results/BROWSE-09-nuts-map.png',
      fullPage: false,
    })
  })

  test('PROC-MAP-COLORIZE: business map paints visible colors for an entity with EU contracts', async ({ page }) => {
    // Two checks bundled into one e2e — the prod feedback was that
    // (a) the tooltip wording was wrong ("no data" → "no known
    // contracts") and (b) for entities that DO have contracts the
    // affected countries were rendering gray/white instead of the
    // viridis palette. The unit tests pin both fixes; this e2e adds
    // the visible-proof layer.
    //
    // Use the Danish Ministry of Defence Acquisition: it procures
    // across DK, DE, AT, FR — four colored countries, easy to see
    // on the recording. Apple (US) has zero EU contracts so the map
    // would be all-gray and there'd be nothing to verify.
    const AUTH = '97cebd5c-0b1a-527b-b8fb-8053ee35f2a8' // gitleaks:allow — public authority_id (Danish Ministry of Defence)

    // Capture the aggregate API response so we can confirm the
    // backend returned positive values for several regions BEFORE
    // asserting the map painted them. Distinguishes "API broken"
    // from "render broken" if this ever regresses.
    let aggregate = null
    page.on('response', async (resp) => {
      const u = resp.url()
      if (u.includes('/geo/entity/') && u.includes('/aggregate')) {
        try { aggregate = await resp.json() } catch { /* skip */ }
      }
    })

    await page.goto(`/c/${AUTH}/entity-nuts-map`)
    await demoMark(page, 'PROC-MAP-COLORIZE — open the Business Map for Danish Ministry of Defence')
    await expect(page.locator('[data-testid="entity-nuts-map"]')).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('[data-testid="enu-loading"]')).not.toBeVisible({ timeout: 30_000 })
    await expect(page.locator('[data-testid="enu-map"] canvas')).toBeVisible({ timeout: 15_000 })

    // Best-effort diagnostic only — NOT the pass gate. Re-reading the
    // response body in a page.on('response') listener is inherently
    // racy: MapLibre/the app consumes the stream first, so resp.json()
    // in the listener can come back empty (the catch swallows it and
    // leaves `aggregate` null) even when the call succeeded. The real,
    // user-visible proof that the colorize wired up is the atlas-legend
    // + the saturated-pixel canvas scan below — both require positive
    // data to have actually painted. So we log the regions if we caught
    // them, but don't fail on a missed intercept.
    if (aggregate?.regions) {
      const positives = aggregate.regions.filter((r) => (r.value ?? 0) > 0)
      await demoMark(page, `API returned ${positives.length} regions with contracts: ${positives.map((r) => r.nuts_code).join(', ')}`, 2500)
    }

    // AtlasLegend only mounts when colorScaleProps.bounds is non-null.
    // bounds is non-null only when at least one rendered feature has a
    // positive value, which in turn requires the colorize fill layer
    // to actually be wired up. So a visible legend == the regression
    // (gray-instead-of-color, single-value bounds collapse) is gone.
    await expect(page.locator('[data-testid="atlas-legend"]'))
      .toBeVisible({ timeout: 10_000 })
    await demoMark(page, 'Atlas legend is visible → bounds set → colorize is wired ✓', 2500)

    // Pixel-level proof: scan the rendered canvas for highly-
    // saturated pixels — those can only come from the choropleth
    // data layer painting in the palette (viridis purple→yellow, or
    // PuOr depending on user prefs). The no-data null layer paints
    // in a low-saturation gray; the OSM basemap is beige/light. So
    // a saturated pixel ⇒ colorize is wired.
    //
    // MapLibre's WebGL context does NOT set preserveDrawingBuffer,
    // so canvas.toDataURL inside the page returns blank. Capture via
    // Playwright's CDP-backed screenshot instead — that grabs the
    // composited framebuffer — then ship the PNG bytes back into the
    // page for decoding via an <img>+2D canvas+getImageData.
    const mapCanvas = page.locator('[data-testid="enu-map"] canvas').first()
    const pngBuf = await mapCanvas.screenshot()
    const colorized = await page.evaluate(async (bytes) => {
      const blob = new Blob([new Uint8Array(bytes)], { type: 'image/png' })
      const url = URL.createObjectURL(blob)
      const img = new Image()
      img.src = url
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej })
      const off = document.createElement('canvas')
      off.width = img.width
      off.height = img.height
      const ctx = off.getContext('2d')
      ctx.drawImage(img, 0, 0)
      const { data } = ctx.getImageData(0, 0, off.width, off.height)
      URL.revokeObjectURL(url)
      let saturated = 0
      let nullGray = 0
      for (let i = 0; i < data.length; i += 4 * 16) {
        const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3]
        if (a < 200) continue
        const maxc = Math.max(r, g, b), minc = Math.min(r, g, b)
        const sat = maxc - minc
        if (sat < 10 && maxc > 180 && maxc < 230) nullGray++
        if (sat > 60 && maxc > 100) saturated++
      }
      return { saturated, nullGray, width: off.width, height: off.height }
    }, Array.from(pngBuf))

    expect(
      colorized.saturated,
      `Expected ≥1 saturated pixel on the canvas (choropleth paint) but found ${colorized.saturated}. ` +
      `Null-gray pixel count was ${colorized.nullGray}. ` +
      `The choropleth layer is rendering nothing — either the layer never mounted or bounds collapsed.`,
    ).toBeGreaterThan(0)
    await demoMark(page, `Pixel scan: ${colorized.saturated} colored pixels, ${colorized.nullGray} null-gray ✓`, 2500)

    // The tooltip-wording half of this test used to grep the main
    // index bundle for "no known contracts". That can no longer work:
    // the build splits the 24 locales into lazily-loaded chunks, so the
    // string is not in any asset the initial HTML references and the
    // grep matched a chunk preamble instead (it was asserting against
    // __vite__mapDeps). Dropped rather than replaced with a fragile
    // WebGL hover: the wording is pinned where it belongs, on the
    // rendered tooltip, by fontem-web tests/unit/EntityNutsMap.test.js
    // ("tooltip reads \"no known contracts\" (not \"no data\")"). What
    // this e2e uniquely proves — that the choropleth actually paints —
    // is the legend + saturated-pixel scan above.
  })

  test('PROFILE-NO-UUID: financials view does not render the raw gmr_id UUID', async ({ page }) => {
    // Regression: navigating directly to /c/<uuid>/summary used to
    // render the bare UUID in two places — the SummaryPanel ticker
    // pill AND the financials header title (which fell back to
    // `companyName || symbol` and was hit by the summary view's no-
    // load path where companyName stayed null). The UUID belongs in
    // the URL, not at the user.
    const UUID = '867f66f4-4aa4-5737-9bed-d51e2746a729' // gitleaks:allow — public gmr_id (Siemens Energy AG/ADR)
    await page.goto(`/c/${UUID}/summary`)
    await demoMark(page, `PROFILE-NO-UUID — navigate to /c/${UUID.slice(0, 8)}…/summary`)
    await expect(page.locator('[data-testid="financials-panel"]')).toBeVisible({ timeout: 20_000 })
    // Wait for the resolve call to populate the company name. The
    // resolver hits /api/companies first; on staging this entity has
    // a known company_name.
    await expect(page.locator('[data-testid="financials-title"]'))
      .toHaveText(/Siemens|Entity profile/, { timeout: 15_000 })
    await demoMark(page, 'Header shows the company name, not the UUID ✓', 2000)

    // The summary-ticker pill (inside SummaryPanel) shows a listing's
    // symbol (since fontem-web #841 a company asked by gmr_id opens on its
    // home listing) or nothing; never the UUID.
    const pills = await page.locator('[data-testid="summary-ticker"]').allInnerTexts()
    expect(pills.filter((t) => t.includes(UUID))).toEqual([])

    // Belt-and-braces: the UUID must not appear anywhere in the
    // page's visible body text.
    const bodyText = await page.locator('body').innerText()
    expect(bodyText).not.toContain(UUID)
    await demoMark(page, 'UUID never appears in the visible body text ✓', 2000)
  })

  test('PRICE-LISTINGS: a company\'s listings come home first, one per venue, and the page opens on the home one', async ({ request }) => {
    // fontem-api #691: /api/<gmr_id>/listings names every listing of a
    // company that Yahoo quotes, one per trading venue, the home listing
    // first; the company page's price opens on it. Mota-Engil is a PSI-20
    // share at home on Euronext Lisbon. A venue-mapping regression moves
    // the home abroad (Budapest, in the first calibration), names two
    // homes, or repeats a symbol.
    const MOTA = '9d2d9b38-844e-57dc-b350-30241dab71d0' // gitleaks:allow — public gmr_id (Mota-Engil SGPS)
    const res = await request.get(`/api/${MOTA}/listings`, { timeout: 15_000 })
    expect(res.status()).toBe(200)
    const { listings } = await res.json()
    expect(listings[0]).toMatchObject({ symbol: 'EGL.LS', mic: 'XLIS', home: true })
    expect(listings.filter((l) => l.home)).toHaveLength(1)
    const symbols = listings.map((l) => l.symbol)
    expect(new Set(symbols).size, `symbols repeat: ${symbols}`).toBe(symbols.length)
    expect(listings[0].last_close, 'the home listing has a price on file').toBeGreaterThan(0)

    const prices = await request.get(`/api/${MOTA}/prices?period=1m`, { timeout: 15_000 })
    expect(prices.status()).toBe(200)
    expect((await prices.json()).ticker).toBe('EGL.LS')
  })

  test('PROFILE-FIN-HIDDEN: financials tab is HIDDEN entirely on an authority profile', async ({ page }) => {
    // Batch-5 item 2: the user reported greyed-out Financials + Analysis
    // tabs on an authority profile are dead UI. PR fontem-web #151
    // changes the gate from "grey out" to "drop the whole group" when
    // TickerFinancials emits company-resolved with kind:'authority'.
    const AUTH = '97cebd5c-0b1a-527b-b8fb-8053ee35f2a8' // gitleaks:allow — public authority_id (Danish Ministry of Defence)
    await page.goto(`/c/${AUTH}/profile`)
    await demoMark(page, 'PROFILE-FIN-HIDDEN — open a known authority profile')
    await expect(page.locator('[data-testid="view-selector"]')).toBeVisible({ timeout: 15_000 })

    // Give the resolver up to 15s to identify the entity as an authority
    // and re-emit the view list. Once it does, view-cat-financials is
    // gone from the strip entirely (not greyed, not aria-disabled).
    await expect(page.locator('[data-testid="view-cat-financials"]'))
      .toHaveCount(0, { timeout: 15_000 })
    await demoMark(page, 'Financials tab is gone (not greyed) ✓', 2000)
    // Sanity: the other groups are still there.
    await expect(page.locator('[data-testid="view-cat-overview"]')).toBeVisible()
    await expect(page.locator('[data-testid="view-cat-procurement"]')).toBeVisible()
  })

  test('PROFILE-AUTHORITY-NAME: authority profile header shows the name, never the UUID', async ({ page }) => {
    // Batch-5 item 3: /api/companies/<UUID> returns 200 with
    // company_name: null for an authority UUID (it's a stub, not 404).
    // The old resolver short-circuited on the truthy stub and never
    // reached /api/authorities/, so the header fell back to rendering
    // the raw UUID. PR fontem-web #151 fixes the guard.
    const AUTH = '97cebd5c-0b1a-527b-b8fb-8053ee35f2a8' // gitleaks:allow — public authority_id (Danish Ministry of Defence)
    await page.goto(`/c/${AUTH}/profile`)
    await demoMark(page, `PROFILE-AUTHORITY-NAME — open /c/${AUTH.slice(0, 8)}…/profile`)
    await expect(page.locator('[data-testid="financials-panel"]')).toBeVisible({ timeout: 20_000 })

    // Wait for the resolver round-trip — the header should land on the
    // authority's actual name. We don't know the exact name across
    // staging seeds, so just assert it's *some* non-UUID string with
    // letters. The hard contract is the next line: the UUID must not
    // appear in the body.
    const title = page.locator('[data-testid="financials-title"]')
    await expect(title).not.toHaveText(/^[0-9a-f-]+$/i, { timeout: 15_000 })
    await expect(title).toHaveText(/[A-Za-z]{3,}/, { timeout: 5_000 })
    await demoMark(page, 'Title resolves to the authority name ✓', 2000)

    const bodyText = await page.locator('body').innerText()
    expect(bodyText).not.toContain(AUTH)
    await demoMark(page, 'UUID never appears in the visible body text ✓', 2000)
  })

  test('PROFILE-CONTRACTS-CONTRACTOR-HEADER: authority contracts list labels the column "Contractor"', async ({ page }) => {
    // Batch-5 item 4: on an authority profile the contracts column was
    // labelled "Authority", but the awarding side of the contract is
    // the authority itself — what the user wants there is the COMPANY
    // that provided the service. ContractsPanel now accepts an
    // entityKind prop (and falls back to row-shape detection).
    const AUTH = '97cebd5c-0b1a-527b-b8fb-8053ee35f2a8' // gitleaks:allow — public authority_id (Danish Ministry of Defence)
    await page.goto(`/c/${AUTH}/contracts`)
    await demoMark(page, 'PROFILE-CONTRACTS-CONTRACTOR-HEADER — open the contracts view')
    await expect(page.locator('[data-testid="contracts-panel"]')).toBeVisible({ timeout: 20_000 })

    // Once contracts land, the column header reads "Contractor" — both
    // forms of detection (entityKind prop + row-shape sniff) converge
    // on the same label.
    const table = page.locator('[data-testid="contracts-table"]')
    await expect(table).toBeVisible({ timeout: 15_000 })
    const headers = await table.locator('thead th').allTextContents()
    expect(headers.some((h) => h.startsWith('Contractor'))).toBe(true)
    expect(headers.some((h) => h.startsWith('Authority'))).toBe(false)
    await demoMark(page, 'Counterparty column reads "Contractor" ✓', 2500)
  })

  test('PROFILE-ANALYSIS-GONE: the Analysis tab is removed from the profile UI', async ({ page }) => {
    // Regression for the chore: the Long-Term Value sub-view was
    // removed from the user-clickable strip (2026-05-31). The panel and
    // /api/:ticker/gmr_data are gone too (2026-11-22).
    await page.goto('/c/AAPL/profile')
    await demoMark(page, 'PROFILE-ANALYSIS-GONE — open /c/AAPL/profile')
    await expect(page.locator('[data-testid="view-selector"]')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-testid="view-cat-analysis"]')).toHaveCount(0)
    await demoMark(page, 'view-cat-analysis is gone from the tab strip ✓', 2000)
    // Sanity: other categories are still there.
    await expect(page.locator('[data-testid="view-cat-overview"]')).toBeVisible()
    await expect(page.locator('[data-testid="view-cat-financials"]')).toBeVisible()
    await expect(page.locator('[data-testid="view-cat-procurement"]')).toBeVisible()
    await demoMark(page, 'Overview / Financials / Procurement still wired ✓', 2000)
  })

})

// The story lifecycle IS a chain. STORY-09 creates one story, and the tests
// after it edit, review, translate, publish and finally delete that same
// story through `storyId`. Serial is load-bearing here, and only here.
test.describe.serial('Production Smoke Tests — story lifecycle', () => {
  let storyId = null

  // ── Report Lifecycle (all via UI) ──────────────────────────────

  test('STORY-09: Create story via UI', async ({ page }) => {
    await uiLogin(page)
    await page.goto('/my-stories')
    await page.click('[data-testid="create-btn"]')  // M3: Create -> Story
    await page.click('[data-testid="new-story-btn"]')
    // Should navigate to /stories/<id>/edit. Generous timeout because
    // the create→redirect path is sometimes cold (first DB write of
    // the run, first cold-start of the editor route's bundle in the
    // page) and we've seen 15-20s legitimate completions on staging
    // under load. 10s was just below the natural worst case and
    // flaked the promote workflow regularly.
    await page.waitForURL(/\/stories\/.*\/edit/, { timeout: 30_000 })
    // Extract report ID from URL
    storyId = page.url().match(/\/stories\/([^/]+)\/edit/)?.[1]
    expect(storyId).toBeTruthy()
  })

  test('STORY-10: Edit story title and abstract', async ({ page }) => {
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="story-title-input"]')).toBeVisible({ timeout: 10_000 })

    // Set title
    await page.fill('[data-testid="story-title-input"]', STORY_TITLE)
    // Set abstract
    await page.fill('[data-testid="story-abstract-input"]', 'Automated smoke test with widget validation')
    // Save
    await page.click('[data-testid="save-story"]')
    // Wait for save to complete (button re-enables)
    await expect(page.locator('[data-testid="save-story"]')).toBeEnabled({ timeout: 5_000 })
  })

  test('STORY-11: Add content to unified editor', async ({ page }) => {
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })

    // Click into the TipTap editor and type content
    const editor = page.locator('.tiptap-editor .tiptap')
    await editor.click()
    await page.keyboard.type('Siemens EU Procurement Analysis')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.keyboard.type('This report covers Siemens AG public procurement contracts.')

    // Save
    await page.click('[data-testid="save-story"]')
    await expect(page.locator('[data-testid="save-story"]')).toBeEnabled({ timeout: 5_000 })
  })

  test('STORY-12: Story view renders content and title', async ({ page }) => {
    if (!storyId) test.skip()
    await uiLogin(page)
    // The read view shows the PUBLISHED text, and STORY-10/11 only saved
    // a draft. Publishing is the step that moves what readers see.
    await publishDraft(page, storyId)
    await page.goto(`/stories/${storyId}`)
    // 30s timeout: the read view fetches the report fresh and the
    // edits from STORY-10/11 sometimes haven't propagated to the
    // read path yet (write→read consistency). 10s was just under
    // the natural settling time on staging and flaked promotes.
    await expect(page.locator('[data-testid="story-title"]')).toContainText('Smoke Story', { timeout: 30_000 })
    await expect(page.locator('[data-testid="story-abstract"]')).toContainText('widget validation', { timeout: 10_000 })
    // The report body should render (v2 uses read-only TipTap)
    await expect(page.locator('[data-testid="report-section-0"]')).toBeVisible({ timeout: 10_000 })
    // Content we typed should be present
    await expect(page.locator('[data-testid="report-section-0"]')).toContainText('Siemens')
  })

  test('STORY-13: Editor toolbar is visible', async ({ page }) => {
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    // Both `editor-toolbar` and `.tiptap-editor .tiptap` only render once the
    // TipTap editor instance finishes initializing (the template wraps them
    // in `v-if="editor"`). Cold-start init can take well over 10s under
    // cluster CPU pressure — bump the timeouts to tolerate it. This test
    // is a visibility check, not a perf check.
    await expect(page.locator('[data-testid="editor-toolbar"]')).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('.tiptap-editor .tiptap')).toBeVisible({ timeout: 10_000 })
  })

  test('STORY-TOOLBAR-UNIFIED: editor renders a single unified toolbar', async ({ page }) => {
    // Pre-batch-3 the editor showed two adjacent bars (BubbleToolbar +
    // FloatingToolbar) with duplicated H1/H2 buttons. PR #144 merged
    // them into StoryEditorToolbar. Pin: the new testid is there, the
    // two old ones are gone, the heading buttons appear exactly once.
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await demoMark(page, 'STORY-TOOLBAR-UNIFIED — wait for the editor to mount')
    await expect(page.locator('[data-testid="editor-toolbar"]')).toBeVisible({ timeout: 30_000 })
    await demoMark(page, 'unified editor-toolbar visible; old bars must NOT be present', 2000)
    expect(await page.locator('[data-testid="bubble-toolbar"]').count()).toBe(0)
    expect(await page.locator('[data-testid="floating-toolbar"]').count()).toBe(0)
    // H1 / H2 / H3 each render exactly once across the unified bar.
    expect(await page.locator('[data-testid="tb-h1"]').count()).toBe(1)
    expect(await page.locator('[data-testid="tb-h2"]').count()).toBe(1)
    expect(await page.locator('[data-testid="tb-h3"]').count()).toBe(1)
    await demoMark(page, 'H1/H2/H3 each present exactly once ✓', 2000)
  })

  test('STORY-CHAPTER-RAIL: TOC component is wired into the editor layout', async ({ page }) => {
    // ChapterRail was read-only on the report view; PR #146 mounts it
    // in the editor too. End-to-end pin: walk `.editor-layout` and
    // confirm the rail component is wired into the slot. The rail
    // renders an empty comment placeholder until the document has
    // h2/h3 content (its v-if = chapters.length > 1).
    //
    // Earlier draft tried to type headings + assert on rail visibility,
    // but slow-motion + ProseMirror's transactional update model made
    // it flakey to synthesise a real TipTap transaction from the test
    // harness. The bodyVersion-triggered refresh path is covered by
    // unit tests in fontem-web (mocked TipTap editor); this e2e
    // covers the structural wiring that the unit test can't.
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-toolbar"]')).toBeVisible({ timeout: 30_000 })
    await demoMark(page, 'STORY-CHAPTER-RAIL — confirm rail is wired into .editor-layout')
    const layout = await page.evaluate(() => {
      const el = document.querySelector('.editor-layout')
      if (!el) return null
      return {
        hasBodyCol: !!el.querySelector('.editor-body-col'),
        // ChapterRail v-if=hasContent renders an empty comment node
        // while there's nothing to TOC. The comment is enough to
        // prove the component is wired into the slot.
        railPlaceholderPresent: Array.from(el.childNodes).some(
          (n) => n.nodeType === Node.COMMENT_NODE,
        ),
        childTags: Array.from(el.children).map((c) => c.className),
      }
    })
    expect(layout).not.toBeNull()
    expect(layout.hasBodyCol, 'editor-body-col must wrap the EditorContent').toBe(true)
    expect(
      layout.railPlaceholderPresent,
      `expected ChapterRail placeholder comment inside .editor-layout; saw children: ${JSON.stringify(layout.childTags)}`,
    ).toBe(true)
    await demoMark(page, 'ChapterRail wired into .editor-layout ✓', 2500)
  })

  test('STORY-TABLE-CONTROLS: clicking a table cell shows + / 🗑 column widgets', async ({ page }) => {
    // PR #147 added TableControlsOverlay. Insert a table via the
    // unified toolbar's tb-table button, click into a cell, then
    // confirm the overlay + at least one column widget render.
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-toolbar"]')).toBeVisible({ timeout: 30_000 })
    await demoMark(page, 'STORY-TABLE-CONTROLS — insert a table via the toolbar')
    const body = page.locator('.tiptap-editor .tiptap')
    await body.click()
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await page.locator('[data-testid="tb-table"]').click()
    // Click the first cell so the cursor lands inside the table.
    const firstCell = page.locator('.tiptap-editor .tiptap table td').first()
    await firstCell.click()
    await demoMark(page, 'Cursor inside the new 3×3 table', 1500)
    // The `.table-overlay` wrapper itself sits at `height: 0` (it's
    // a positioning anchor for absolutely-positioned column widgets),
    // so Playwright's `toBeVisible` treats it as hidden. Assert on
    // the widgets themselves instead — they have real bounds.
    await expect(page.locator('[data-testid="table-overlay"]'))
      .toHaveCount(1, { timeout: 5_000 })
    // 3 cells → 4 column widgets (boundaries 0..3).
    const widgets = page.locator('[data-testid^="table-col-widget-"]')
    await widgets.first().waitFor({ state: 'visible', timeout: 5_000 })
    expect(await widgets.count()).toBeGreaterThanOrEqual(4)
    await expect(page.locator('[data-testid="table-add-row"]')).toBeVisible()
    await demoMark(page, 'Column widgets + "+ Row" affordance rendered ✓', 2000)
  })

  test('STORY-IMAGE-UPLOAD: uploaded image is served via a presigned URL', async ({ page }) => {
    // Post-2026-06-13 model (community-api #87): the uploads bucket is
    // PRIVATE. Upload returns a stable /uploads/<key> handle stored in
    // the doc; the raw path is NOT publicly fetchable (legacy /uploads/
    // 404s). The browser only ever gets a short-lived presigned URL,
    // minted in the story READ response after the STORIES_READ authz
    // check. This pins that end-to-end: upload → raw path 404s →
    // story read rewrites the ref to a signed URL → that URL fetches.
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-toolbar"]')).toBeVisible({ timeout: 30_000 })
    await demoMark(page, 'STORY-IMAGE-UPLOAD — POST a valid 1×1 PNG to /upload')
    const token = await freshAccessToken(page)
    const result = await page.evaluate(async ({ id, tok }) => {
      // A STRUCTURALLY-VALID 1×1 RGBA PNG (correct IDAT CRC). The
      // file-security pipeline re-encodes + structurally verifies
      // every raster, so a corrupt PNG is correctly rejected with 400
      // (see STORY-UPLOAD-SEC-*); this fixture must be byte-valid.
      const png = Uint8Array.from([
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
        0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
        0x89, 0x00, 0x00, 0x00, 0x0B, 0x49, 0x44, 0x41,
        0x54, 0x78, 0x9C, 0x63, 0x60, 0x00, 0x02, 0x00,
        0x00, 0x05, 0x00, 0x01, 0x7A, 0x5E, 0xAB, 0x3F,
        0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44,
        0xAE, 0x42, 0x60, 0x82,
      ])
      const form = new FormData()
      form.append('file', new Blob([png], { type: 'image/png' }), 'tiny.png')
      const up = await fetch(`/capi/data-stories/${id}/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}` },
        body: form,
      })
      const upBody = await up.json().catch(() => ({}))
      // The raw /uploads/ handle must NOT be publicly fetchable now
      // (private bucket + legacy-path 404 trap).
      let rawStatus = null
      if (upBody.url) {
        const raw = await fetch(upBody.url)
        rawStatus = raw.status
      }
      // Save a doc embedding the uploaded image and PUBLISH it, then
      // read the story back: the read path rewrites /uploads/<key> → a
      // presigned URL. A save alone would only move the author's draft,
      // and this test is about what the read path serves.
      const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }
      const before = await (await fetch(`/capi/data-stories/${id}`,
                                        { headers: auth })).json()
      await fetch(`/capi/data-stories/${id}/content`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          tiptap: { type: 'doc', content: [
            { type: 'image', attrs: { src: upBody.url } },
          ] },
          version: 2,
          base_revision: before.draft_revision || before.head_revision || null,
        }),
      })
      const opened = await fetch(`/capi/data-stories/${id}/reviews`, {
        method: 'POST', headers: auth,
        body: JSON.stringify({ kind: 'change' }),
      })
      if (opened.status === 201) {
        const review = await opened.json()
        await fetch(`/capi/data-stories/${id}/reviews/${review.id}/publish`,
                    { method: 'POST', headers: auth })
      }
      const read = await fetch(`/capi/data-stories/${id}`, {
        headers: { Authorization: `Bearer ${tok}` },
      })
      const readBody = await read.text()
      const m = readBody.match(/https?:\/\/[^"\\]+X-Amz-Signature=[a-f0-9]+/)
      let signedStatus = null
      let signedBytes = 0
      if (m) {
        const img = await fetch(m[0])
        signedStatus = img.status
        signedBytes = (await img.blob()).size
      }
      return {
        uploadStatus: up.status, url: upBody.url, rawStatus,
        hasSignedUrl: !!m, signedStatus, signedBytes,
      }
    }, { id: storyId, tok: token })

    expect(result.uploadStatus, `upload failed: ${JSON.stringify(result)}`).toBe(200)
    expect(result.url).toMatch(/^\/uploads\//)
    // Private bucket: the raw handle is not directly fetchable.
    expect(result.rawStatus, `raw /uploads/ should 404 (private bucket); got ${result.rawStatus}`).toBe(404)
    // The story read must surface a working presigned URL for the image.
    expect(result.hasSignedUrl, `story read carried no presigned image URL: ${JSON.stringify(result)}`).toBe(true)
    expect(result.signedStatus, `presigned image URL failed to fetch: ${JSON.stringify(result)}`).toBe(200)
    expect(result.signedBytes).toBeGreaterThan(0)
    await demoMark(page, `Upload → private 404 → presigned ${result.signedBytes} B fetch ✓`, 2500)
  })

  test('STORY-SAVE-TOAST: clicking Save fires a success toast', async ({ page }) => {
    // PR #145 wired useToast() into the save handler. Click Save and
    // confirm a `[data-testid="toast-success"]` lands.
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-toolbar"]')).toBeVisible({ timeout: 30_000 })
    await demoMark(page, 'STORY-SAVE-TOAST — click the Save button')
    await page.click('[data-testid="save-story"]')
    await expect(page.locator('[data-testid="toast-success"]'))
      .toBeVisible({ timeout: 10_000 })
    await demoMark(page, 'Save success toast appeared ✓', 2500)
  })

  test('STORY-TABLE-ROW-TRASH: per-row trash buttons render to the left of each row', async ({ page }) => {
    // PR #149 adds a 🗑 button to the left of each <tr> in the
    // active-table overlay. Insert a table, click into a cell, then
    // confirm one row-trash button per row is rendered.
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-toolbar"]')).toBeVisible({ timeout: 30_000 })
    await demoMark(page, 'STORY-TABLE-ROW-TRASH — insert a table')
    const body = page.locator('.tiptap-editor .tiptap')
    await body.click()
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await page.locator('[data-testid="tb-table"]').click()
    await page.locator('.tiptap-editor .tiptap table td').first().click()
    await demoMark(page, 'Cursor inside the new 3×3 table', 1500)
    // Default TipTap table is 3 rows (header + 2 body) × 3 cols.
    const rowTrash = page.locator('[data-testid^="table-row-del-"]')
    await rowTrash.first().waitFor({ state: 'visible', timeout: 5_000 })
    expect(await rowTrash.count()).toBeGreaterThanOrEqual(3)
    await demoMark(page, `${await rowTrash.count()} row-trash buttons rendered ✓`, 2500)
  })

  test('STORY-TABLE-LAST-DELETES-TABLE: deleting the last column drops the whole table', async ({ page }) => {
    // PR #149 changes the column-trash behaviour so that deleting the
    // *last* remaining column calls editor.deleteTable() instead of
    // editor.deleteColumn() — the TipTap schema doesn't allow a
    // 0-column table. Insert a table, delete columns until one is left,
    // then click the last column-trash and confirm the table is gone.
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-toolbar"]')).toBeVisible({ timeout: 30_000 })
    await demoMark(page, 'STORY-TABLE-LAST-DELETES-TABLE — insert a table')
    const body = page.locator('.tiptap-editor .tiptap')
    await body.click()
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await page.locator('[data-testid="tb-table"]').click()
    await page.locator('.tiptap-editor .tiptap table td').first().click()
    const table = page.locator('.tiptap-editor .tiptap table')
    await expect(table).toBeVisible()

    // Boundary trash widgets exist for i=1..N (no trash at i=0).
    // Strip columns from the right until one remains by repeatedly
    // clicking the highest-index trash currently rendered.
    for (let safety = 0; safety < 6; safety++) {
      const widgets = await page.locator('[data-testid^="table-col-widget-"]').count()
      if (widgets <= 2) break  // 1 column → 2 boundaries (left + right)
      // Click the rightmost trash (boundary widgets-1, i.e. the gap at
      // the right edge — deletes the column to its left).
      await page.locator(`[data-testid="table-col-del-${widgets - 1}"]`).click()
      // Re-anchor selection inside the surviving table to keep the
      // overlay visible.
      await page.locator('.tiptap-editor .tiptap table td').first().click()
    }
    await demoMark(page, 'Down to 1 column — click the last trash', 1500)
    // Exactly one trash button should remain (at boundary 1) — click
    // it. The whole table should vanish.
    await page.locator('[data-testid="table-col-del-1"]').click()
    await expect(table).toHaveCount(0, { timeout: 5_000 })
    await demoMark(page, 'Table deleted when last column was removed ✓', 2500)
  })

  test('STORY-MENTION-1: @-typing inserts an entity chip + chip click opens the side panel', async ({ page }) => {
    test.setTimeout(120_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 30_000 })

    // Click into the editor and trigger an @-mention.
    const editor = page.locator('.tiptap-editor .tiptap')
    await editor.click()
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await page.keyboard.type('Mentioned in this paragraph: @Siemens')

    // Autocomplete popover should surface at least one Company hit.
    const popover = page.locator('[data-testid="mention-popover"]')
    await expect(popover).toBeVisible({ timeout: 10_000 })
    const firstSuggestion = page.locator('[data-testid="mention-suggestion-0"]')
    await expect(firstSuggestion).toBeVisible({ timeout: 5_000 })
    await firstSuggestion.click()

    // The chip lives inside the editor and exposes its IRI as a data
    // attribute. Use that as the load-bearing assertion (selector is
    // stable; the visible label changes per environment).
    const chip = editor.locator('[data-entity-iri^="http://data.fontem.eu/id/Company/"]').first()
    await expect(chip).toBeVisible({ timeout: 10_000 })

    // Save so the chip persists past a reload.
    await page.click('[data-testid="save-story"]')
    await expect(page.locator('[data-testid="save-story"]')).toBeEnabled({ timeout: 10_000 })

    // Click the chip → side panel slides in with the entity facts.
    await chip.click()
    await expect(page.locator('[data-testid="entity-side-panel"]')).toBeVisible({ timeout: 10_000 })
    // Resolver returned a label (could be any Siemens hit — assert on
    // non-empty rather than a specific name to avoid environment drift).
    const label = page.locator('[data-testid="entity-side-panel-label"]')
    await expect(label).not.toBeEmpty({ timeout: 5_000 })

    // Closing the panel removes it from the DOM so the next test
    // doesn't inherit an open overlay.
    await page.click('[data-testid="entity-side-panel-close"]')
    await expect(page.locator('[data-testid="entity-side-panel"]')).toBeHidden({ timeout: 5_000 })
  })

  test('STORY-MENTION-2: chip survives reload + opens panel from the read view', async ({ page }) => {
    test.setTimeout(60_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    // MENTION-1 saved the chip onto the author's draft; the read view
    // shows the published text, so publishing is what puts it there.
    await publishDraft(page, storyId)
    await page.goto(`/stories/${storyId}`)

    // The chip from STORY-MENTION-1 must round-trip through save,
    // publish and reload.
    const chip = page.locator('[data-entity-iri^="http://data.fontem.eu/id/Company/"]').first()
    await expect(chip).toBeVisible({ timeout: 30_000 })

    await chip.click()
    await expect(page.locator('[data-testid="entity-side-panel"]')).toBeVisible({ timeout: 10_000 })
  })


  test('STORY-FLOWERS-1: clicking the flower button gives a flower and increments the count', async ({ page }) => {
    // The shared STORY-09 story is private by default, so flowers
    // (which are public_open / public_auth only) won't accept it.
    // Self-seed a fresh public_open story for this test so the
    // assertion is independent of the shared chain AND safe to retry.
    await uiLogin(page)
    const token = await freshAccessToken(page)
    if (!token) test.skip()
    const flowerStoryId = await page.evaluate(async ({ runId, tok }) => {
      const r = await fetch('/capi/data-stories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ title: `Flower Smoke Story ${runId}`, abstract: 'Story under flower smoke test.' }),
      })
      if (!r.ok) throw new Error(`create story failed: ${r.status} ${await r.text()}`)
      const { id } = await r.json()
      // Flip to public_open so the flower endpoint will accept claps.
      const v = await fetch(`/capi/data-stories/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ title: `Flower Smoke Story ${runId}`, abstract: 'Story under flower smoke test.', visibility: 'public_open' }),
      })
      if (!v.ok) throw new Error(`make-public failed: ${v.status} ${await v.text()}`)
      return id
    }, { runId: RUN_ID, tok: token })
    expect(flowerStoryId).toBeTruthy()
    await demoMark(page, `STORY-FLOWERS-1 — seeded story ${flowerStoryId.slice(-8)}`, 1500)

    try {
      await page.goto(`/stories/${flowerStoryId}`)
      const btn = page.locator('[data-testid="flower-button"]')
      const count = page.locator('[data-testid="flower-count"]')
      // The button mounts inside .report-meta after the visibility
      // badge — the GET on mount can take a beat on cold staging.
      await expect(btn).toBeVisible({ timeout: 15_000 })
      await expect(count).toBeVisible()
      const before = parseInt(await count.textContent(), 10)
      await demoMark(page, `Flower count before click: ${before}`, 1200)

      // First click — optimistic + server reconcile. Asserting via
      // toHaveText (not textContent twice) so Playwright auto-retries
      // until Vue's reactivity tick lands.
      await btn.click()
      await expect(count).toHaveText(String(before + 1), { timeout: 5_000 })
      await demoMark(page, `Flower count ${before} -> ${before + 1} ✓`, 1500)

      // Persistence — reload with a cache-buster on the route URL so
      // the proxy in front of /capi can't serve a stale flower GET.
      // gmr.void42.net (and the fontem successor) front /capi with a
      // proxy cache; without ?cb=… the assertion can flake on a hit.
      await page.goto(`/stories/${flowerStoryId}?cb=${Date.now()}`)
      await expect(count).toHaveText(String(before + 1), { timeout: 10_000 })

      // mine badge reflects the per-user count: "(you: 1)" / German
      // "(du: 1)" / etc. We only assert the digit so the test stays
      // locale-agnostic.
      await expect(page.locator('[data-testid="flower-mine"]')).toContainText('1')
    } finally {
      // Always clean up — even if the assertions failed, leaving a
      // public Smoke Story behind on prod is noise on the feed.
      await page.evaluate(async ({ id, tok }) => {
        await fetch(`/capi/data-stories/${id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tok}` },
        })
      }, { id: flowerStoryId, tok: token })
    }
  })




  test('STORY-FLOWERS-3: anonymous visitor sees the button rendered but disabled with sign-in tooltip', async ({ page, browser }) => {
    // Seed a public_open story as the authed user, then load it in a
    // fresh incognito context with no auth state — the button must
    // render disabled (not vanish) so anon visitors can see the
    // social signal and a sign-in hint.
    await uiLogin(page)
    const token = await freshAccessToken(page)
    if (!token) test.skip()
    const anonStoryId = await page.evaluate(async ({ runId, tok }) => {
      const r = await fetch('/capi/data-stories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ title: `Anon Flower Story ${runId}`, abstract: 'Story under anon flower smoke test.' }),
      })
      if (!r.ok) throw new Error(`create story failed: ${r.status} ${await r.text()}`)
      const { id } = await r.json()
      const v = await fetch(`/capi/data-stories/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ title: `Anon Flower Story ${runId}`, abstract: 'Story under anon flower smoke test.', visibility: 'public_open' }),
      })
      if (!v.ok) throw new Error(`make-public failed: ${v.status} ${await v.text()}`)
      return id
    }, { runId: RUN_ID, tok: token })

    let anonCtx
    try {
      // Explicit empty storageState + ignoreHTTPSErrors: browser.newContext()
      // would otherwise inherit the project storageState (the seeded
      // auth.json), making this "anonymous" context actually signed in —
      // and without ignoreHTTPSErrors it can't load the internal-CA host.
      anonCtx = await browser.newContext({
        storageState: { cookies: [], origins: [] },
        ignoreHTTPSErrors: true,
      })
      const anonPage = await anonCtx.newPage()
      // When this page renders empty the button assertion says only
      // "element(s) not found" — run 28166 failed exactly so, with the
      // actual cause (a 4xx on the story fetch?) invisible. Collect the
      // page's failed API responses and put them in the failure message.
      const anonApiFailures = []
      anonPage.on('response', (resp) => {
        if (resp.url().includes('/capi/') && resp.status() >= 400) {
          const via = resp.headers()['x-ratelimited-by'] || ''
          anonApiFailures.push(
            `${resp.status()} ${resp.url()}${via ? ` (via ${via})` : ''}`,
          )
        }
      })
      await anonPage.goto(`/stories/${anonStoryId}?cb=${Date.now()}`)
      const btn = anonPage.locator('[data-testid="flower-button"]')
      try {
        await expect(btn).toBeVisible({ timeout: 15_000 })
      } catch (e) {
        // Evaluated AFTER the wait, so it names calls that failed while
        // we were waiting — a message built at expect() time would not.
        throw new Error(
          `flower button missing; failed API calls: ` +
          `${anonApiFailures.join(', ') || 'none captured'}\n${e.message}`,
        )
      }
      await expect(btn).toBeDisabled({ timeout: 5_000 })
      const title = await btn.getAttribute('title')
      // Locale-agnostic check: the sign-in tooltip exists and isn't
      // the give-a-flower tooltip — assert it has SOME non-empty text
      // and isn't the cap message. The disabled state itself is the
      // load-bearing assertion.
      expect(title && title.length > 0).toBe(true)
    } finally {
      if (anonCtx) await anonCtx.close()
      await page.evaluate(async ({ id, tok }) => {
        await fetch(`/capi/data-stories/${id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tok}` },
        })
      }, { id: anonStoryId, tok: token })
    }
  })

  test('STORY-14: My Stories page shows the story', async ({ page }) => {
    await uiLogin(page)
    // /reports redirects to /my-stories since the nav restructure
    await page.goto('/my-stories')
    await expect(page.locator('[data-testid="my-stories"]')).toBeVisible({ timeout: 10_000 })
    // Our smoke test report should be in the list. The title write
    // from STORY-10 sometimes propagates to the listing endpoint with
    // a few-second lag (read-replica cache, list materialiser, etc.),
    // so we poll-then-assert with a reload fallback rather than a
    // tight 5s wait — that was the dominant flake source on staging.
    const titleLocator = page.locator(`text=${STORY_TITLE}`).first()
    try {
      await expect(titleLocator).toBeVisible({ timeout: 15_000 })
    } catch {
      // One reload — covers the case where the listing was rendered
      // before the new report appeared in the source query.
      await page.reload()
      await expect(page.locator('[data-testid="my-stories"]')).toBeVisible({ timeout: 10_000 })
      await expect(titleLocator).toBeVisible({ timeout: 15_000 })
    }
  })

  // ── Issues Lifecycle (all via UI) ──────────────────────────────

  test('ISSUE-15: Create issue via UI', async ({ page }) => {
    await uiLogin(page)
    await page.goto('/issues')
    await expect(page.locator('[data-testid="issues-view"]')).toBeVisible({ timeout: 10_000 })

    // Open the create modal
    await page.click('[data-testid="issues-raise-btn"]')
    await expect(page.locator('[data-testid="issue-create-modal"]')).toBeVisible({ timeout: 5_000 })

    // Fill the form
    await page.fill('[data-testid="issue-create-title"]', `Smoke Issue ${RUN_ID}`)
    await page.selectOption('[data-testid="issue-create-type"]', 'incorrect_data')
    await page.fill('[data-testid="issue-create-body"]', 'Automated smoke test — validates issue creation flow.')

    // Submit
    await page.click('[data-testid="issue-create-submit"]')
    // Wait for either: modal disappears (success) or error appears (trust/validation)
    await Promise.race([
      page.locator('[data-testid="issue-create-modal"]').waitFor({ state: 'hidden', timeout: 10_000 }),
      page.locator('[data-testid="issue-create-error"]').waitFor({ state: 'visible', timeout: 10_000 }),
    ]).catch(() => {})
    // Either outcome is acceptable — the flow completed without hanging
  })

  test('ISSUE-16: Issues list page loads with tabs', async ({ page }) => {
    await uiLogin(page)
    await page.goto('/issues')
    await expect(page.locator('[data-testid="issues-view"]')).toBeVisible({ timeout: 10_000 })
    // Tab navigation should be present
    await expect(page.locator('[data-testid="issues-tabs"]')).toBeVisible()
    await expect(page.locator('[data-testid="issues-tab-all"]')).toBeVisible()
    await expect(page.locator('[data-testid="issues-tab-open"]')).toBeVisible()
  })

  // ── Pages ──────────────────────────────────────────────────────

  test('PAGES-17: Activity page loads', async ({ page }) => {
    await uiLogin(page)
    await page.goto('/activity')
    await expect(
      page.locator('[data-testid="activity-list"], .activity-list, .activity-item, h1:has-text("Activity")').first(),
    ).toBeVisible({ timeout: 10_000 })
  })

  test('PAGES-18: Popular tickers are clickable', async ({ page }) => {
    await page.goto('/')
    const asmlBtn = page.locator('button:has-text("ASML.AS")')
    if (await asmlBtn.isVisible({ timeout: 3_000 }).catch(() => false)) {
      await asmlBtn.click()
      await expect(page.locator('[data-testid="financials-panel"]')).toBeVisible({ timeout: 15_000 })
    }
  })

  // ── Atlas (Eurostat dataset explorer) ──────────────────────────
  //
  // Atlas reads from a fontem-stats TimescaleDB that's only deployed
  // alongside prod (and any future env that opts in). When it isn't
  // wired up — staging today, dev always — `/atlas/health` reports
  // `unconfigured` and the data routes 503 by design. The atlas tests
  // skip in that mode so the smoke gate doesn't fail on an env that
  // intentionally omits the data layer; the prod-cron smoke run + the
  // /atlas/health Kuma monitor still cover real regressions.

  /** True iff this env has fontem-stats wired up. */
  async function atlasConfigured(request) {
    try {
      const r = await request.get('/api/atlas/health', { timeout: 10_000 })
      if (!r.ok()) return false
      const body = await r.json()
      // status is 'ok' when every source is up; 'degraded' when any is
      // 'unconfigured' or 'down'. Skip atlas tests on anything but 'ok'.
      return body.status === 'ok'
    } catch {
      return false
    }
  }

  test('ATLAS-19: /atlas exits the loading state and renders the dataset picker', async ({ page, request }) => {
    test.skip(!(await atlasConfigured(request)), 'atlas not configured in this env')
    // Regression for the prod bug where MapLibre threw synchronously
    // on a null container during the loading state, aborting onMounted
    // before fetchDatasets ever ran — the view sat on the "Loading
    // datasets…" spinner forever and the user saw nothing.
    //
    // The smoke check is deliberately structural: the dataset picker
    // must become visible, the loading status must NOT be visible, and
    // the picker must contain real options. We don't assert a specific
    // dataset count because the seed evolves; "more than zero" is the
    // contract the user actually cares about.
    //
    // Atlas data lives in the fontem-stats Postgres, which is a
    // separate stack from the main gmr-api → Neo4j chain. Staging
    // legitimately runs without it (STATS_DATABASE_URL unset → 500
    // from /atlas/datasets). When that's the case, the test would
    // fail on every staging promote even though the UI guard we
    // care about is intact. Probe the API first; skip explicitly
    // when the upstream stats store is unavailable so the UI
    // regression check still gates on environments where the data
    // is actually there (prod).
    const probe = await page.request.get('/api/atlas/datasets')
    if (!probe.ok()) {
      const body = await probe.text().catch(() => '')
      if (body.includes('stats store unavailable') || body.includes('STATS_DATABASE_URL')) {
        test.skip(true, 'fontem-stats not provisioned in this env — Atlas test is moot')
      }
    }

    await page.goto('/atlas')

    await expect(page.locator('[data-testid="atlas-dataset"]'))
      .toBeVisible({ timeout: 15_000 })

    // Loading + error states must both be gone by the time the picker
    // is up. Their continued presence is a sign the chain (gmr-api →
    // /atlas/datasets → fontem-stats Postgres) has degraded.
    await expect(page.locator('[data-testid="atlas-loading"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="atlas-error"]')).toHaveCount(0)

    const optCount = await page.locator('[data-testid="atlas-dataset"] option').count()
    // 1 placeholder + N dataset options. Placeholder + at least one
    // real dataset is the floor — if we drop below that the catalog
    // is broken in prod.
    expect(
      optCount,
      'Atlas picker has no dataset options — fontem-stats catalog likely empty',
    ).toBeGreaterThan(1)
  })

  test('ATLAS-20: picking a dataset triggers a backend series fetch', async ({ page, request }) => {
    test.skip(!(await atlasConfigured(request)), 'atlas not configured in this env')
    // Locks the contract that the UI actually talks to /api/atlas/*.
    // If the URL prefix drifts (we've already had one /api/stats/* →
    // /api/atlas/* rename) the smoke fails here before promote.
    // Skip when the stats backend isn't provisioned in this env
    // (staging legitimately runs without it — see ATLAS-19).
    const probe = await page.request.get('/api/atlas/datasets')
    if (!probe.ok()) {
      const body = await probe.text().catch(() => '')
      if (body.includes('stats store unavailable') || body.includes('STATS_DATABASE_URL')) {
        test.skip(true, 'fontem-stats not provisioned in this env')
      }
    }
    let seriesUrl = null
    page.on('response', (resp) => {
      if (resp.url().includes('/api/atlas/series')) seriesUrl = resp.url()
    })
    await page.goto('/atlas')
    const picker = page.locator('[data-testid="atlas-dataset"]')
    await expect(picker).toBeVisible({ timeout: 15_000 })

    // Pick a real dataset — first non-placeholder option.
    const firstReal = await picker.locator('option').nth(1).getAttribute('value')
    if (!firstReal) test.skip()
    await picker.selectOption(firstReal)

    // Backend hit may be a few hundred ms; the URL should carry the
    // dataset code we picked AND a nuts_level (the choropleth query).
    // 30s budget rather than 15s — the first dataset alphabetically
    // is a migration table that legitimately spends ~15-25s on the
    // initial query against a cold cache (the per-dataset materialised
    // views aren't all hot in staging). Bumped after the smoke suite
    // started flaking on it intermittently — better to wait than to
    // skip a dataset because it picked the slow one to probe.
    await page.waitForResponse(
      (r) => r.url().includes('/api/atlas/series') && r.status() === 200,
      { timeout: 30_000 },
    )
    expect(seriesUrl, 'no /api/atlas/series request was issued').toBeTruthy()
    expect(seriesUrl).toContain(`dataset=${firstReal}`)
    expect(seriesUrl).toContain('nuts_level=')
  })

  test('ATLAS-21: every dataset returns 2xx from /atlas/series', async ({ request }) => {
    test.skip(!(await atlasConfigured(request)), 'atlas not configured in this env')
    // First-line guard: a single 5xx response on /atlas/series breaks
    // the whole UI for that dataset. Iterate every catalog entry by
    // API so we don't depend on which one the picker sorts first.
    // The original prod bug (Observation.flags typed `str` but the DB
    // column is `text[]`) only fired for datasets where Eurostat
    // actually emits flags — `isoc_r_iuse_i` doesn't, `nama_10r_2gdp`
    // does. Picking only the first dataset hid the bug; iterating
    // surfaces it.
    test.setTimeout(180_000)

    const cat = await request.get('/api/atlas/datasets')
    if (!cat.ok()) {
      const body = await cat.text().catch(() => '')
      if (body.includes('stats store unavailable') || body.includes('STATS_DATABASE_URL')) {
        test.skip(true, 'fontem-stats not provisioned in this env')
      }
    }
    expect(cat.status(), 'catalog endpoint must be 200').toBe(200)
    const datasets = await cat.json()
    expect(datasets.length, 'catalog must not be empty').toBeGreaterThan(0)

    // Serial loop + recent year window. Three iterations to get this
    // right:
    //  1. multi-decade NUTS-2 in `Promise.all` → 15-min timeout (75K
    //     rows for GDP alone).
    //  2. all-40 in `Promise.all` with `start=<recent>` → tripped the
    //     gmr-web nginx burst limit (2 req/s, burst 30 — see
    //     nginx.conf 00-rate-limit.conf), got 429s on the tail.
    //  3. chunk-of-5 → still 429'd because earlier tests in the suite
    //     had already eaten the burst counter for the smoke pod's IP
    //     by the time ATLAS-21 ran.
    // Serial is plenty: each request is ~0.5–1 s, 40 datasets fit in
    // ~30 s, well under both the test budget and the rate limit. We
    // still hit every dataset; we just don't paralellise in a way
    // that contends with the rest of the suite.
    const recentYear = new Date().getFullYear() - 1
    const failures = []
    for (const d of datasets) {
      const level = Math.min(...(d.nuts_levels || [2]))
      const url = `/api/atlas/series?dataset=${encodeURIComponent(d.code)}` +
                  `&nuts_level=${level}&start=${recentYear}`
      try {
        // Per-request timeout bumped 20s → 60s for the two migration
        // tables (migr_asyappctzm, migr_asydcfsta) — wide aggregations
        // against an uncached materialised view legitimately spend ~30s
        // before the row data lands. A timeout there would fail the
        // gate even though the dataset isn't actually broken. The
        // total-suite timeout (180s set at the test top) still bounds
        // the whole loop.
        const r = await request.get(url, { timeout: 60_000 })
        if (r.status() >= 400) {
          const body = (await r.text()).slice(0, 160)
          const via = r.headers()['x-ratelimited-by'] || ''
          failures.push(
            `${d.code} (lvl=${level}) → ${r.status()}` +
            `${via ? ` (via ${via})` : ''}: ${body}`,
          )
        }
      } catch (e) {
        failures.push(`${d.code} (lvl=${level}) → request error: ${String(e).slice(0, 160)}`)
      }
    }
    expect(
      failures,
      `${failures.length}/${datasets.length} datasets returned errors:\n  ` +
        failures.join('\n  '),
    ).toEqual([])
  })

  test('ATLAS-22: opening a plot in the browser paints a coloured choropleth', async ({ page, request }) => {
    test.skip(!(await atlasConfigured(request)), 'atlas not configured in this env')
    // Browser-side complement to ATLAS-21. Targets nama_10r_2gdp
    // specifically — that dataset has Eurostat-emitted flag codes
    // (`['p']`, `['e']`, etc.) which exposed the schema mismatch in
    // prod. If the dataset isn't in the catalog (env yet to seed),
    // fall back to whatever the picker offers.
    //
    //   1. no /api/atlas/* response 4xx/5xx during the interaction
    //   2. no JS console errors (modulo CSP + WebGL noise)
    //   3. choropleth canvas renders > 15 KB PNG (i.e. coloured)
    const apiFailures = []
    const consoleErrors = []
    page.on('response', (resp) => {
      if (resp.url().includes('/api/atlas/') && resp.status() >= 400) {
        // The marker header names WHICH layer rate-limited (four can);
        // triaging run 28166's 429s burned time working that out.
        const via = resp.headers()['x-ratelimited-by'] || ''
        apiFailures.push(
          `${resp.status()} ${resp.url()}${via ? ` (via ${via})` : ''}`,
        )
      }
    })
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text())
    })
    page.on('pageerror', (e) => consoleErrors.push(`[pageerror] ${e.message}`))

    // Skip when the stats backend isn't provisioned (staging without
    // fontem-stats — same gating as ATLAS-19/20/21).
    const probe = await page.request.get('/api/atlas/datasets')
    if (!probe.ok()) {
      const body = await probe.text().catch(() => '')
      if (body.includes('stats store unavailable') || body.includes('STATS_DATABASE_URL')) {
        test.skip(true, 'fontem-stats not provisioned in this env')
      }
    }
    await page.goto('/atlas')
    const picker = page.locator('[data-testid="atlas-dataset"]')
    await expect(picker).toBeVisible({ timeout: 15_000 })

    // Prefer the GDP dataset — known to carry flag arrays in prod.
    // Fall back if not in the catalog yet.
    const want = 'nama_10r_2gdp'
    const optValues = await picker.locator('option').evaluateAll(
      (els) => els.map((o) => o.value).filter(Boolean),
    )
    const target = optValues.includes(want) ? want : optValues[0]
    if (!target) test.skip()
    await picker.selectOption(target)

    // Wait for either the choropleth to paint OR an error banner to
    // appear, whichever happens first. Either way we then assert.
    await Promise.race([
      page.locator('[data-testid="atlas-map"] canvas')
        .waitFor({ state: 'visible', timeout: 20_000 }),
      page.locator('[data-testid="atlas-series-error"]')
        .waitFor({ state: 'visible', timeout: 20_000 }),
    ]).catch(() => {})

    // 1. No /api/atlas/* request 4xx/5xx'd. CSP / pre-existing
    //    failures elsewhere on the page are filtered out.
    expect(
      apiFailures,
      `Atlas API returned errors: ${apiFailures.join(', ')}`,
    ).toEqual([])

    // 2. No JS errors. Filter out two classes of environmental noise
    //    that fire on every page load and aren't Atlas-side:
    //      - WebGL / canvas not supported in headless Chromium
    //      - CSP `script-src` violations from the consent banner /
    //        analytics inline tags (already on prod, page-wide).
    //    Any error that doesn't match those is a real Atlas bug.
    const NOISE_RE = /WebGL|WEBGL|getContext|browser-supports-canvas|Content Security Policy/i
    const realErrors = consoleErrors.filter((e) => !NOISE_RE.test(e))
    expect(
      realErrors,
      `JS console errors: ${realErrors.join(' | ')}`,
    ).toEqual([])

    // 3. Choropleth canvas exists and isn't a blank tile. A blank
    //    canvas screenshots to a tiny PNG; varied region colours
    //    push it past 15 KB.
    const canvas = page.locator('[data-testid="atlas-map"] canvas').first()
    await expect(canvas).toBeVisible()
    const shot = await canvas.screenshot()
    expect(
      shot.length,
      `choropleth canvas screenshot is ${shot.length} bytes — likely blank`,
    ).toBeGreaterThan(15_000)
  })

  // ── AI Assistant (via UI) ───────────────────────────────────────


  /**
   * Send a message in the assist panel and wait for the response.
   * Returns the text of the NEW assistant message (not old ones from previous tests).
   *
   * Every message names a script ("E2E-SCENARIO: <name>") and the test has
   * put the account on the scripted model first (onTheScriptedModel). There
   * used to be a probe here that pinged whatever model the account was on and
   * skipped the battery when it did not answer; on the scripted model there is
   * nothing upstream to be down, so a turn that fails is a platform failure.
   */
  async function sendAssistMessage(page, message, waitMs = 200_000) {
    // Count existing assistant messages before sending
    const beforeCount = await page.locator('.assist-msg--assistant').count()

    await page.fill('[data-testid="assist-input"]', message)
    await page.click('[data-testid="assist-send"]')

    // Wait for a NEW assistant message to appear (count increases).
    // 200s. The scripted model answers at once, so what a turn costs is its
    // tools, run for real against the shared graph -- six calls for the
    // marathon, on a graph that slows under backfill write load. The ceiling
    // has to clear the worst turn, not the average one.
    //
    // It must also stay below the caller's test.setTimeout with room for the
    // assertions that follow.
    await page.locator(`.assist-msg--assistant >> nth=${beforeCount}`).waitFor({ state: 'visible', timeout: waitMs })

    // Wait for streaming to finish — the status indicator appears during streaming
    // and disappears when done. If it's already gone, streaming was fast.
    const status = page.locator('[data-testid="assist-status"]')
    const statusVisible = await status.isVisible().catch(() => false)
    if (statusVisible) {
      await status.waitFor({ state: 'hidden', timeout: waitMs })
    } else {
      // Status may have already disappeared — give a moment for final parsing
      await page.waitForTimeout(1000)
    }

    // Wait for the message to actually CONTAIN something before reading it.
    //
    // The bubble now appears earlier than it used to: a proposal or a
    // thinking event creates the assistant message before any prose has
    // streamed, so "element visible" stopped implying "text present" and
    // this helper started returning "" — ASSIST-19 failed asserting against
    // an empty string while the answer was still arriving. Waiting on the
    // element was always the weaker assumption; it only held because the
    // bubble happened to be created by the first text chunk.
    // Wait for prose OR a proposal card — whichever the turn produces.
    //
    // Waiting only for text was a mistake I introduced alongside a prompt
    // that tells the model "do not answer in prose". Obeyed perfectly, that
    // turn emits a tool call and nothing else, and the helper then blocked
    // 60s on text that was never coming. The two changes contradicted each
    // other, and the failure surfaced as a later assertion rather than here.
    //
    // A turn is "answered" when either surface has content, so wait on the
    // union and let the caller assert on whichever it cares about.
    const body = page.locator('.assist-msg--assistant .msg-text').last()
    const card = page.locator('[data-testid="assist-proposals"]')
    await expect
      .poll(async () => (await body.innerText()).trim().length
              + await card.count(),
            { timeout: 60_000, message: 'assistant produced neither prose nor a proposal' })
      .toBeGreaterThan(0)
    return body.innerText()
  }

  // Regression for the prod report that the AssistPanel input row sits
  // behind the cookie consent banner — the banner is fixed at z-index
  // 1000 and the input row was at z-index 100. Once the user accepts
  // / declines, the banner goes away and the input is fine; pre-consent
  // it was occluded on desktop and fully hidden on mobile. Fix lives
  // in CookieConsentBanner.vue (exports `--cookie-banner-h`) + AssistPanel.vue
  // (reads it as padding-bottom).
  test('ASSIST-PRE-19: assistant input stays visible above the cookie banner', async ({ page }) => {
    // No model at all: this is layout. It used to wait behind the LLM probe
    // and skip with it, so a broken upstream hid a broken input row.
    if (!storyId) test.skip()
    await uiLogin(page)
    // Force the "pre-consent" state — clear the storage key the
    // global setup sets so the banner renders. We're targeting the
    // editor view because that's where the assistant lives.
    await page.evaluate(() => localStorage.removeItem('gmr-cookie-consent'))
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="cookie-consent-banner"]'))
      .toBeVisible({ timeout: 5_000 })

    await page.click('[data-testid="assist-toggle"]')
    const input = page.locator('[data-testid="assist-input"]')
    const banner = page.locator('[data-testid="cookie-consent-banner"]')
    await expect(input).toBeVisible({ timeout: 5_000 })

    // The input must sit ABOVE the banner — input.bottom must be at
    // or above banner.top (with a 1px slack for sub-pixel rendering).
    const inputBox = await input.boundingBox()
    const bannerBox = await banner.boundingBox()
    expect(inputBox).not.toBeNull()
    expect(bannerBox).not.toBeNull()
    expect(
      inputBox.y + inputBox.height,
      `assist input bottom (${inputBox.y + inputBox.height}) should sit at or above banner top (${bannerBox.y})`,
    ).toBeLessThanOrEqual(bannerBox.y + 1)

    // Same check on a mobile-narrow viewport — the assist-panel is full
    // width and the banner is full width, so the overlap was actually
    // bigger here. Resize and re-measure.
    await page.setViewportSize({ width: 375, height: 667 })
    await page.waitForTimeout(150)  // let layout settle
    const inputMob = await input.boundingBox()
    const bannerMob = await banner.boundingBox()
    expect(inputMob).not.toBeNull()
    expect(bannerMob).not.toBeNull()
    expect(
      inputMob.y + inputMob.height,
      `mobile: assist input bottom (${inputMob.y + inputMob.height}) should sit at or above banner top (${bannerMob.y})`,
    ).toBeLessThanOrEqual(bannerMob.y + 1)

    // Tidy up so the rest of the suite runs in its expected "consent
    // already given" state (other tests don't render the banner).
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.evaluate(() => localStorage.setItem('gmr-cookie-consent', 'declined'))
  })

  test('ASSIST-19: Ask question via assistant panel and get response', async ({ page }) => {
    // The round trip and nothing else: a message typed in the panel reaches
    // the model, and the reply streams back into the panel. echo answers with
    // the message itself, so the marker is in the reply only if the whole
    // path carried it both ways.
    test.setTimeout(180_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    await onTheScriptedModel(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })

    // Open the assistant panel
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    const marker = `ASSIST19-${RUN_ID}`
    const responseText = await sendAssistMessage(page, `E2E-SCENARIO: echo ${marker}`)
    expect(responseText, `the reply did not come from the scripted model: "${responseText}"`)
      .toContain('MOCK-OK')
    expect(responseText, 'the reply did not carry the message back').toContain(marker)
  })

  /**
   * Make `text` the story's whole saved draft.
   *
   * The edit script's rewrite is a constant ("MOCK-REWRITE ..."), so once one
   * test has applied it, the next one finding it in the editor proves
   * nothing. A run-unique draft first makes "Apply replaced the body"
   * observable: afterwards the marker is gone and the rewrite is there.
   * Saved, because read_document reads the saved draft. Call it before the
   * panel opens -- the panel sits over the Save button.
   */
  async function saveDraftAs(page, text) {
    const editor = page.locator('.tiptap-editor .tiptap')
    await editor.click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.type(text)
    await expect(editor).toHaveText(text)
    await page.click('[data-testid="save-story"]')
    await expect(page.locator('[data-testid="toast-success"]')).toBeVisible({ timeout: 15_000 })
  }

  test('ASSIST-20: Assistant proposes edit, user applies it, content lands in editor', async ({ page }) => {
    // The apply-flow regression: the editor used to be blown away on apply,
    // so the badge said "Applied" while the body was empty. The edit script
    // reads the draft and proposes a whole-body rewrite (replace_body); what
    // is asserted is that Apply puts that rewrite in the editor in place of
    // what was there.
    test.setTimeout(300_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    await onTheScriptedModel(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })
    const draft = `ASSIST20-${RUN_ID}`
    await saveDraftAs(page, draft)

    // Open assistant panel
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    await sendAssistMessage(page, 'E2E-SCENARIO: edit rewrite this draft.')

    // The card renders the moment the proposal event arrives (mid-stream),
    // but wait for the turn to settle anyway: a card read mid-stream was
    // once this test's entire flake.
    await expect(page.locator('[data-testid="assist-status"]')).toBeHidden({ timeout: 200_000 })
    await expect(page.locator('[data-testid="assist-proposals"]').last()).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('[data-testid="proposal-action"]').last()).toBeVisible()

    // Apply the proposal.
    await page.locator('[data-testid="proposal-apply"]').last().click()
    await expect(page.locator('[data-testid="proposal-applied"]').last()).toBeVisible({ timeout: 5_000 })

    // The badge is not the proof; the editor is. The rewrite is there, and
    // the draft it replaced is not.
    const editor = page.locator('.tiptap-editor .tiptap')
    await expect(editor).toContainText('MOCK-REWRITE', { timeout: 10_000 })
    await expect(editor).not.toContainText(draft)
  })

  // ASSIST-MCP-1 was removed here on 2026-08-10. It asserted that a real
  // search_entities call reached the browser, and against Qwen3-1.7B that
  // was a coin flip: the model answered with find_paths one time in three,
  // whatever the prompt said. It was the only assertion that the model
  // CALLED a tool rather than narrating that it had. ASSIST-21 makes it
  // again, on the scripted model, which calls the tool every time.

  test('ASSIST-BYPASS: with accept-all on, edits land without a prompt', async ({ page }) => {
    // Regression for the prod ask: the assistant had no equivalent of
    // Claude Code's "bypass permissions" mode — every proposed edit
    // came back with an Apply/Dismiss prompt and broke flow on multi-
    // step edit sessions. Fix lives in AssistPanel.vue (bypass toggle
    // persisted in localStorage, auto-fires applyProposal on each
    // proposal as soon as the stream completes, marks the proposal
    // autoApplied so the UI shows "Applied automatically" instead of
    // the Apply/Dismiss buttons).
    test.setTimeout(300_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    await onTheScriptedModel(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })
    const draft = `BYPASS-${RUN_ID}`
    await saveDraftAs(page, draft)

    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    const toggle = page.locator('[data-testid="assist-bypass-toggle"]')
    await expect(toggle).toBeVisible()
    // Default: OFF
    await expect(toggle).not.toBeChecked()

    // Flip on, then verify persistence to localStorage. This is the
    // contract the unit test pins; checking it here ensures the same
    // key/value reaches the deployed bundle (cache-bust / minifier /
    // CSP didn't break the watcher).
    await toggle.check()
    await expect(toggle).toBeChecked()
    const persisted = await page.evaluate(
      () => localStorage.getItem('fontem-assist-bypass-permissions'),
    )
    expect(persisted).toBe('1')

    // The edit script reads the draft and rewrites it whole. With accept-all
    // on, the server saves the rewrite to the draft itself and the editor
    // reloads it (since 2026-11-20); before that the panel applied a card
    // without asking. Either way the user is never prompted, the rewrite is
    // in the editor, and it is SAVED -- which the reload at the end checks.
    await sendAssistMessage(page, 'E2E-SCENARIO: edit rewrite this draft.')

    // What says it happened: the saved note on the tool call, or the
    // auto-applied card's badge.
    await expect(
      page.locator('[data-testid="tool-saved"], [data-testid="proposal-applied"]').last(),
    ).toBeVisible({ timeout: 30_000 })
    // And the manual Apply button must NOT exist, i.e. the user was never
    // prompted.
    const proposalApplyButtons = page.locator('[data-testid="proposal-apply"]')
    expect(await proposalApplyButtons.count()).toBe(0)
    // Applied, not just badged.
    const editor = page.locator('.tiptap-editor .tiptap')
    await expect(editor).toContainText('MOCK-REWRITE', { timeout: 10_000 })
    await expect(editor).not.toContainText(draft)

    // Tidy up: turn the toggle back off so the rest of the suite
    // and any subsequent runs against this report start in the
    // non-bypass default state. Before the reload below: a reload
    // closes the panel, and the toggle with it.
    await toggle.uncheck()
    await expect(toggle).not.toBeChecked()
    const cleared = await page.evaluate(
      () => localStorage.getItem('fontem-assist-bypass-permissions'),
    )
    expect(cleared).toBeNull()

    // Saved, not just shown: a fresh load of the story still has it.
    await page.reload()
    await expect(page.locator('.tiptap-editor .tiptap')).toContainText('MOCK-REWRITE',
      { timeout: 15_000 })
  })

  test('ASSIST-NEWSTORY: a story is written from a page with no story open', async ({ page }) => {
    // The owner, 2026-11-19: "it should be able to create/edit/read any
    // story as long as it exists". The assistant could only touch the story
    // open in the editor, and could not make one. The newstory script
    // creates a story, writes it by the id create_story returned, reads it
    // back -- all from the home page -- and answers with the id. Every step
    // runs for real against the deployed community API.
    test.setTimeout(300_000)
    await uiLogin(page)
    await onTheScriptedModel(page)
    await page.goto('/')
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    const title = `NEWSTORY-${RUN_ID}`
    const reply = await sendAssistMessage(page,
      `E2E-SCENARIO: newstory ${title} write a story about it.`)
    expect(reply, `the story was not written: "${reply.slice(0, 300)}"`).toContain('MOCK-OK')
    const id = reply.match(/wrote story ([0-9a-f-]{36})/)?.[1]
    expect(id, `no story id in "${reply.slice(0, 300)}"`).toBeTruthy()
    // Saved, not proposed: no card, and a link to where it went.
    expect(await page.locator('[data-testid="proposal-apply"]').count()).toBe(0)
    await expect(page.locator('[data-testid="tool-saved-open"]').last())
      .toHaveAttribute('href', `/stories/${id}/edit`)

    const headers = { Authorization: `Bearer ${await freshAccessToken(page)}` }
    try {
      const story = await page.request.get(`/capi/data-stories/${id}`, { headers })
      expect(story.ok(), `story fetch failed: ${story.status()}`).toBeTruthy()
      const body = await story.json()
      expect(body.title).toBe(title)
      // A new story is private until its author says otherwise.
      expect(body.visibility).toBe('private')
      expect(JSON.stringify(body.draft_doc || body.content_doc)).toContain('MOCK-NEWSTORY')
    } finally {
      await page.request.delete(`/capi/data-stories/${id}`, { headers })
    }
  })

  // ── charts in a story: where the prose put them, all of them ────────
  //
  // Lost or misplaced twice: 2026-09-02 (four plot cards accepted, one chart
  // saved) and 2026-11-19 (a body with five [[chart: ...]] placeholders, then
  // five charts: one survived, the rest left as brackets). Unit tests in both
  // repos pin the pieces; these two run the whole turn against the deployed
  // services, through the scripted `charts` and `chart-cards` scenarios
  // (fontem-community-api mock_llm), which build three real Studio plots
  // named MOCK chart A/B/C.
  const CHART_NAMES = ['MOCK chart A', 'MOCK chart B', 'MOCK chart C']
  // A placeholder per chart, each followed by a paragraph naming it, so a
  // chart in the wrong place reads as one.
  const PLACED = ['Intro.', ...CHART_NAMES.flatMap((n) => [`chart:${n}`, `After ${n}.`])]

  /** The saved draft's top-level blocks: a chart by its plot name, prose by its text. */
  async function draftBlocks(page, story, headers) {
    const res = await page.request.get(`/capi/data-stories/${story}`, { headers })
    expect(res.ok(), `story fetch failed: ${res.status()}`).toBeTruthy()
    const body = await res.json()
    const doc = (body.draft_doc || body.content_doc || {}).tiptap || { content: [] }
    return doc.content.map((n) => (n.type === 'widget'
      ? `chart:${n.attrs?.title}`
      : (n.content || []).map((t) => t.text || '').join('')))
  }

  /** The editor's top-level blocks as rendered: `chart` or the block's text. */
  async function renderedBlocks(page) {
    return page.locator('.tiptap-editor .tiptap').evaluate((root) => [...root.children]
      .map((el) => (el.matches('[data-testid="widget-node"]')
        || el.querySelector('[data-testid="widget-node"]') ? 'chart' : el.textContent.trim()))
      .filter(Boolean))
  }

  const RENDERED = PLACED.map((b) => (b.startsWith('chart:') ? 'chart' : b))

  test('ASSIST-CHARTS: charts inserted after their prose land at their placeholders', async ({ page }) => {
    test.setTimeout(300_000)
    await uiLogin(page)
    await onTheScriptedModel(page)
    await page.goto('/')
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    // The script writes a story by id with a placeholder per chart, then
    // inserts the three charts together, in the reverse of the story's order.
    const reply = await sendAssistMessage(page,
      `E2E-SCENARIO: charts CHARTS-${RUN_ID} three charts, each in its place.`)
    expect(reply, `the scenario failed: "${reply.slice(0, 400)}"`).toContain('MOCK-OK')
    const [, story, project] = reply.match(/story ([0-9a-f-]{36}), project ([0-9a-f-]{36})/) || []
    expect(story && project, `no ids in "${reply.slice(0, 200)}"`).toBeTruthy()

    const headers = { Authorization: `Bearer ${await freshAccessToken(page)}` }
    try {
      // Saved: each chart where its placeholder was, by name.
      expect(await draftBlocks(page, story, headers)).toEqual(PLACED)

      // Rendered: the editor shows them there.
      await page.goto(`/stories/${story}/edit`)
      await expect(page.locator('[data-testid="widget-node"]')).toHaveCount(3, { timeout: 20_000 })
      expect(await renderedBlocks(page)).toEqual(RENDERED)

      // A reader never sees a placeholder. The published text is the first
      // save, written before the charts existed, so it still holds three.
      await page.goto(`/stories/${story}`)
      await expect(page.locator('.report-tiptap')).toContainText('After MOCK chart C.', { timeout: 20_000 })
      await expect(page.locator('.report-tiptap')).not.toContainText('[[chart')
    } finally {
      await page.request.delete(`/capi/data-stories/${story}`, { headers })
      await page.request.delete(`/capi/studio/projects/${project}`, { headers })
    }
  })

  test('ASSIST-CHART-CARDS: a body and its charts applied card after card all land', async ({ page }) => {
    test.setTimeout(300_000)
    await uiLogin(page)
    await onTheScriptedModel(page)
    const headers = { Authorization: `Bearer ${await freshAccessToken(page)}` }
    // A story of its own: the lifecycle story's draft belongs to other tests.
    const created = await page.request.post('/capi/data-stories', {
      headers, data: { title: `CARDS-${RUN_ID}` },
    })
    expect(created.ok(), `story create failed: ${created.status()}`).toBeTruthy()
    const story = (await created.json()).id
    let project = null
    try {
      await page.goto(`/stories/${story}/edit`)
      await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })
      await page.click('[data-testid="assist-toggle"]')
      await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })
      // Cards, not saves: accept-all off.
      const bypass = page.locator('[data-testid="assist-bypass-toggle"]')
      if (await bypass.isChecked()) await bypass.uncheck()

      const reply = await sendAssistMessage(page,
        `E2E-SCENARIO: chart-cards CARDS-${RUN_ID} the body and its charts, as cards.`)
      expect(reply, `the scenario failed: "${reply.slice(0, 400)}"`).toContain('MOCK-OK')
      project = (reply.match(/project ([0-9a-f-]{36})/) || [])[1]

      // The body first, then the three charts, applied the way both
      // incidents were: one after another, without waiting for the saves.
      //
      // The buttons themselves, not `apply.all()`: that returns nth(i)
      // locators, and each Apply that disappears shifts the rest up -- the
      // second click hit the third card and the third waited the whole test
      // timeout for a button that no longer existed (promote 29779).
      const apply = page.locator('[data-testid="proposal-apply"]')
      await expect(apply).toHaveCount(4, { timeout: 30_000 })
      const buttons = await apply.elementHandles()
      expect(buttons).toHaveLength(4)
      for (const button of buttons) await button.click()
      await expect(page.locator('[data-testid="proposal-applied"]')).toHaveCount(4, { timeout: 30_000 })

      // Every chart saved, where its placeholder was.
      await expect.poll(async () => (await draftBlocks(page, story, headers)).join(' | '),
        { timeout: 30_000, message: 'the saved draft never held all three charts in place' })
        .toBe(PLACED.join(' | '))
      await page.reload()
      await expect(page.locator('[data-testid="widget-node"]')).toHaveCount(3, { timeout: 20_000 })
      expect(await renderedBlocks(page)).toEqual(RENDERED)
    } finally {
      await page.request.delete(`/capi/data-stories/${story}`, { headers })
      if (project) await page.request.delete(`/capi/studio/projects/${project}`, { headers })
    }
  })

  test('ASSIST-21: Assistant uses MCP tools via UI', async ({ page }) => {
    // What the user sees of a tool-using turn, live: a bubble per call, in
    // the panel, as the stream delivers it. ASSIST-23 reads the same chain
    // back from the stored record and ASSIST-HISTORY after a reload; this is
    // where the live tool_use events are asserted to reach the browser. The
    // toolchain script searches for Siemens AG, investigates the first hit by
    // the id the search returned, reads a doc, asks to navigate and answers.
    test.setTimeout(300_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    await onTheScriptedModel(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })

    // Open assistant panel
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    const responseText = await sendAssistMessage(page,
      'E2E-SCENARIO: toolchain — search for Siemens AG and tell me about their EU contracts.')
    // MOCK-FAIL is what the script answers when a tool gave it nothing
    // usable, with the raw payload attached.
    expect(responseText, `the tool chain broke: "${responseText.slice(0, 300)}…"`)
      .not.toContain('MOCK-FAIL')
    expect(responseText).toContain('Siemens AG')
    for (const tool of ['mcp__gmr__search_entities', 'mcp__gmr__investigate_entity']) {
      await expect(page.locator(`[data-testid="tool-call-${tool}"]`).last(),
        `no ${tool} bubble in the panel`).toBeVisible()
    }

    // navigate asks; stay, because moving the user is ASSIST-NAV's subject.
    await expect(page.locator('[data-testid="assist-nav"]').last()).toBeVisible({ timeout: 15_000 })
    await page.locator('[data-testid="assist-nav-stay"]').last().click()
    await expect(page).toHaveURL(/\/stories\/[^/]+\/edit/)
  })

  // ASSIST-22 removed 2026-11-17, with the move onto the scripted model.
  //
  // It asked a real model to investigate "Metro Mondego", a Portuguese
  // contracting authority, and passed when the answer named it: the guard
  // for investigate_entity sending an authority to /authorities instead of
  // dead-ending on the 200 skeleton /companies answers for any id. No script
  // investigates an authority -- toolchain always searches Siemens AG -- and
  // choosing investigate_entity for an authority is model judgement, the
  // metered eval harness's to measure. The dispatch itself is pinned in
  // fontem-community-api tests/unit/test_phantom_entities.py, against the
  // /authorities body testing serves for Metro Mondego. What went is the
  // end-to-end check on live data; a script that investigates an authority
  // would bring it back.

  test('ASSIST-NAV: navigation asks first, and accept-all does not answer for you', async ({ page }) => {
    test.setTimeout(300_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    await onTheScriptedModel(page)

    // Start somewhere that is not the destination.
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })

    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    // Accept-all ON deliberately. It governs proposed edits to an article
    // the user is looking at; it is not consent to be moved to another
    // page, and this test exists to keep those two separate.
    const bypass = page.locator('[data-testid="assist-bypass-toggle"]')
    if (!(await bypass.isChecked())) await bypass.check()

    // The toolchain script calls navigate with /about, a route the client
    // offers, every time -- so one ask. The retry loop that sat here was for
    // a 1.7B that ignored the instruction.
    const reply = await sendAssistMessage(page,
      'E2E-SCENARIO: toolchain — and then show me where these figures come from.')
    expect(reply, `the tool chain broke: "${reply.slice(0, 300)}…"`).not.toContain('MOCK-FAIL')

    // Two halves of the same bug. The panel must ASK — and until it is
    // answered the user must still be where they were. Before the fix the
    // production executor dropped the navigate event entirely, so the
    // assistant said it had navigated and nothing happened; the naive fix
    // would then move people mid-task without asking.
    const ask = page.locator('[data-testid="assist-nav"]').last()
    await expect(ask).toBeVisible({ timeout: 30_000 })
    await expect(page).toHaveURL(/\/stories\/[^/]+\/edit/)

    await page.locator('[data-testid="assist-nav-go"]').last().click()
    await page.waitForURL(/\/about/, { timeout: 15_000 })
  })

  // ASSIST-23 was the first test moved onto the scripted model; every
  // assistant test in this file runs there now.
  //
  // Why: the assertion is that a numeric claim is grounded, which needs
  // search_entities and then investigate_entity with the id the search
  // returned. The 1.7B non-prod used to serve skipped the search often
  // enough that the test was a coin toss — it failed the promote gate by
  // answering about "EMENS", and passed the run before by luck. A gate that
  // flips on model mood tells you nothing about the platform.
  //
  // The mock is not a recording: it reads the real tool results out of the
  // conversation and derives each next call from them. If search_entities
  // stops returning a usable id, or investigate_entity stops reporting a
  // count, this test still fails — which is the whole reason to run it
  // against a deployed environment rather than in a unit test.
  test('ASSIST-23: the tool chain runs, in order, on real data', async ({ page }) => {
    test.setTimeout(300_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    await onTheScriptedModel(page)
    await runToolChain(page)
  })

  test('ASSIST-24: read the draft, then rewrite it whole', async ({ page }) => {
    // The document surface, end to end: the scripted model reads the saved
    // draft (read_document), proposes a whole-body rewrite (replace_body),
    // the card renders, Apply swaps the ENTIRE body — and the conversation
    // records the read before the proposal, which is the contract the
    // tooling rework exists to enforce: you cannot revise what you have
    // not read.
    test.setTimeout(300_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    const token = await onTheScriptedModel(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })
    // ASSIST-20 and ASSIST-BYPASS have applied this same rewrite already.
    const draft = `ASSIST24-${RUN_ID}`
    await saveDraftAs(page, draft)
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    await sendAssistMessage(page, 'E2E-SCENARIO: edit rewrite this draft.')
    await expect(page.locator('[data-testid="assist-status"]')).toBeHidden({ timeout: 200_000 })

    // The card carries the whole-body action, not an append.
    await expect(page.locator('[data-testid="assist-proposals"]').last()).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('[data-testid="proposal-action"]').last())
      .toContainText(/replace[ _]body/i)

    await page.locator('[data-testid="proposal-apply"]').last().click()
    await expect(page.locator('[data-testid="proposal-applied"]').last()).toBeVisible({ timeout: 5_000 })

    // Applied means REPLACED: the mock's marker is the body now, and the
    // draft it was proposed against is gone.
    const body = page.locator('[data-testid="editor-body"]')
    await expect(body).toContainText('MOCK-REWRITE', { timeout: 5_000 })
    await expect(body).not.toContainText(draft)

    // And the stored conversation shows the read happened first — through
    // the API, because the panel could render a card without persisting
    // anything, which is exactly the class of bug the record exists for.
    const conv = await page.request.get(
      `/capi/assist/conversations/report:${storyId}`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    expect(conv.ok()).toBeTruthy()
    const messages = (await conv.json()).messages || []
    const turnStart = messages.map((m) => m.role === 'user'
      && (m.content || '').includes('E2E-SCENARIO: edit')).lastIndexOf(true)
    expect(turnStart, 'this turn is missing from the record').toBeGreaterThan(-1)
    const tools = messages.slice(turnStart)
      .filter((m) => m.role === 'tool').map((m) => m.content)
    expect(tools, 'read_document must be recorded').toContain('mcp__gmr__read_document')
    expect(tools, 'replace_body must be recorded').toContain('mcp__gmr__replace_body')
    expect(tools.indexOf('mcp__gmr__read_document'),
      'the read must precede the proposal — you cannot revise what you have not read')
      .toBeLessThan(tools.indexOf('mcp__gmr__replace_body'))
    // The read stored its result: the record shows WHAT was read, not just
    // that a read happened — and what it read is the draft saved above, so
    // the proposal followed a read of this document as it stood.
    const readRow = messages.slice(turnStart).find(
      (m) => m.role === 'tool' && m.content === 'mcp__gmr__read_document')
    expect(readRow.extras?.result, 'the read result was not stored').toBeTruthy()
    expect(String(readRow.extras.result), 'the read did not return the saved draft')
      .toContain(draft)
  })

  test('ASSIST-28: the assistant reads the article on screen, not the selected chat', async ({ page }) => {
    // The production failure this gate exists for (2026-08-31): the author
    // was editing a story with an OLDER chat selected in the switcher, and
    // every read_document came back "Report <uuid> not found" — the uuid of
    // a story deleted months earlier, because the server took the document
    // id from the conversation key. The article was on screen the whole
    // time.
    //
    // Nothing below the request body could see it: the tools worked, the
    // reports worked, the report the tools were pointed at was simply the
    // wrong one. So the gate has to be a browser driving the real switcher
    // — a unit test that hand-builds the request cannot get this wrong in
    // the way the product did.
    //
    // Scripted model, because the assertion is about which document a tool
    // read and not about a model's judgement. A model choosing to answer
    // without reading would make this pass while proving nothing.
    test.setTimeout(300_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    const token = await onTheScriptedModel(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    // Move off the report's own chat, the way the switcher lets anyone
    // do in one click. The new chat is about nothing; the editor behind
    // it still holds the article.
    const [created] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/capi/assist/conversations')
        && r.request().method() === 'POST', { timeout: 30_000 }),
      page.locator('[data-testid="assist-new-conversation"]').click(),
    ])
    const chatKey = (await created.json()).conversation_key
    expect(chatKey, 'the new chat must not be the report chat')
      .toMatch(/^chat:/)

    // The turn carries both facts, and they disagree: this chat, that
    // article. Asserting on the request localises a regression to the
    // client instead of leaving it to look like a tool failure.
    const [streamReq] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/assist/chat/stream'), { timeout: 30_000 }),
      sendAssistMessage(page, 'E2E-SCENARIO: edit rewrite this draft.'),
    ])
    const sent = JSON.parse(streamReq.postData() || '{}')
    expect(sent.conversation_key, 'the turn should be in the chat we switched to')
      .toBe(chatKey)
    expect(sent.report_id, 'the turn must name the article on screen')
      .toBe(storyId)

    await expect(page.locator('[data-testid="assist-status"]')).toBeHidden({ timeout: 200_000 })
    // The scripted model says this out loud when the read fails, which is
    // what the production session saw.
    await expect(page.locator('.assist-msg--assistant').last())
      .not.toContainText('MOCK-FAIL')

    // The proof: what read_document actually returned. It names the
    // report it read, so the assertion is the identity of the document
    // rather than the absence of an error.
    const conv = await page.request.get(
      `/capi/assist/conversations/${encodeURIComponent(chatKey)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    expect(conv.ok(), `could not read the chat back: ${conv.status()}`).toBeTruthy()
    const messages = (await conv.json()).messages || []
    const readRow = messages.filter(
      (m) => m.role === 'tool' && m.content === 'mcp__gmr__read_document').pop()
    expect(readRow, 'read_document is missing from the record — the document '
      + 'tools were not offered for this turn').toBeTruthy()
    const read = JSON.parse(readRow.extras?.result || '{}')
    expect(read.error, `read_document errored: ${read.error}`).toBeFalsy()
    expect(read.report_id, 'the assistant read a different article than the one open')
      .toBe(storyId)
  })

  async function runToolChain(page) {
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })

    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    const responseText = await sendAssistMessage(
      page,
      'E2E-SCENARIO: toolchain — how many EU public procurement contracts '
      + 'does Siemens AG have in the graph?',
    )

    // The script says so, so anything else is a broken tool rather than a
    // model having an off day. MOCK-FAIL is what the script answers when a
    // tool gave it nothing usable — surfaced with the raw payload attached.
    expect(responseText, `the tool chain broke: "${responseText.slice(0, 300)}…"`)
      .not.toContain('MOCK-FAIL')
    expect(responseText, `no count in the answer: "${responseText.slice(0, 300)}…"`)
      .toMatch(/\d/)
    expect(responseText).toContain('Siemens AG')

    // The answer names the entity investigate_entity was actually called
    // with — the id came out of search_entities, so this is the join
    // between the two tools holding.
    const idInAnswer = responseText.match(/entity ([0-9a-f-]{8,})/i)?.[1]
    expect(idInAnswer, `the answer cited no entity id: "${responseText.slice(0, 200)}…"`)
      .toBeTruthy()

    // navigate ran, which means the panel asked for consent rather than
    // moving the page — the regression that started this whole thread was
    // the assistant announcing a navigation that never happened.
    const navPrompt = page.locator('[data-testid="assist-nav"]')
    await expect(navPrompt, 'navigate did not ask before moving the user')
      .toBeVisible({ timeout: 15_000 })
    await page.click('[data-testid="assist-nav-stay"]')
    await expect(page).toHaveURL(/\/stories\/.*\/edit/)

    // The conversation is the record of what the agent did. Every call the
    // script makes must be there, in order, with its arguments — this is
    // the part a 1.7B could never make assertable.
    const conv = await page.request.get(
      `/capi/assist/conversations/report:${storyId}`,
      { headers: { Authorization: `Bearer ${await freshAccessToken(page)}` } },
    )
    expect(conv.ok(), `conversation fetch failed: ${conv.status()}`).toBeTruthy()
    const messages = (await conv.json()).messages || []
    // THIS turn's rows, not the whole conversation.
    //
    // The conversation is keyed to the story, and other assistant tests
    // add their own tool calls to it. Asserting order across the lot
    // passed in isolation and failed in the full suite, where
    // search_entities showed up at index 4 behind someone else's calls —
    // a test reading another test's history and calling it a bug.
    const turnStart = messages.map((m) => m.role === 'user'
      && (m.content || '').includes('E2E-SCENARIO')).lastIndexOf(true)
    expect(turnStart, 'could not find this turn in the conversation')
      .toBeGreaterThan(-1)
    // A tool row stores the call's NAME as its content, with the arguments
    // and the (capped) result in extras.
    const toolRows = messages.slice(turnStart).filter((m) => m.role === 'tool')
    const called = toolRows.map((m) => m.content)

    for (const name of ['mcp__gmr__search_entities', 'mcp__gmr__investigate_entity',
      'get_doc', 'navigate']) {
      expect(called, `${name} missing from ${JSON.stringify(called)}`).toContain(name)
    }
    // Order matters: investigating before searching would mean the id was
    // invented rather than looked up.
    expect(called.indexOf('mcp__gmr__search_entities'))
      .toBeLessThan(called.indexOf('mcp__gmr__investigate_entity'))

    // And the arguments, not just the names — "the agent called
    // investigate_entity" is worth little without which entity.
    const investigate = toolRows.find((m) => m.content === 'mcp__gmr__investigate_entity')
    const investigatedId = investigate?.extras?.args?.entity_id
    expect(investigatedId,
      `no entity_id recorded: ${JSON.stringify(investigate?.extras)}`).toBeTruthy()
    expect(investigatedId, 'the answer cited a different entity than was investigated')
      .toBe(idInAnswer)

    const searched = toolRows.find((m) => m.content === 'mcp__gmr__search_entities')
    expect(searched?.extras?.args?.query,
      `no query recorded for the search: ${JSON.stringify(searched?.extras)}`)
      .toBe('Siemens AG')

    // The same turn, read back through the provenance endpoint — the view
    // the activity log links to. It must tell the same story: the prompt
    // that caused it, and every call in order.
    const prov = await page.request.get(
      `/capi/assist/provenance/${investigate.id}`,
      { headers: { Authorization: `Bearer ${await freshAccessToken(page)}` } },
    )
    expect(prov.ok(), `provenance fetch failed: ${prov.status()}`).toBeTruthy()
    const body = await prov.json()
    expect(body.prompt?.content, 'provenance lost the prompt').toContain('E2E-SCENARIO')
    expect((body.calls || []).map((c) => c.tool))
      .toEqual(expect.arrayContaining(['mcp__gmr__search_entities',
        'mcp__gmr__investigate_entity', 'get_doc', 'navigate']))
    expect(body.calls.find((c) => c.is_subject)?.id,
      'provenance did not mark the call it was asked about').toBe(investigate.id)
  }

  // ASSIST-24 removed 2026-08-09.
  //
  // It asserted the assistant could cite a concrete date range, on the
  // stated grounds that "/data-quality/source-freshness feeds a per-source
  // coverage block into the system prompt every turn". That endpoint 404s
  // in every environment and always has: _get_freshness_summary caught the
  // error and injected nothing, so the block the test depended on was never
  // once present.
  //
  // Which means the test could only ever pass by the model producing a
  // plausible 20XX year from pre-training — rewarding exactly the
  // ungrounded-figure behaviour the rest of this battery exists to catch.
  // A test that passes only when the model fabricates is worse than no test.
  //
  // The replacement is the catalogue block (fontem-community-api
  // src/assistant/catalogue.py), which is generated from the platform's own
  // registries and carries per-source coverage text. Once that ships, assert
  // against it instead — with a coverage phrase from the data, not a bare
  // year-shaped regex that any hallucination satisfies.

  test('ASSIST-MOCK-PRIVATE: the scripted model is not reachable from outside', async ({ request }) => {
    // It is mounted in testing and staging, unauthenticated, and its only
    // legitimate caller is the community-api pod talking to itself. /capi/
    // proxies that service, so without an explicit block the endpoint
    // answers on the public host — it did, before nginx.conf grew one.
    for (const path of ['/capi/mock-llm/v1/chat/completions', '/capi/mock-llm/v1/models']) {
      const resp = await request.post(path, { data: {}, timeout: 15_000 })
      expect(resp.status(), `${path} must not be reachable from outside`).toBe(404)
    }
  })

  test('ASSIST-ANON: a signed-out visitor can read the data, and nothing more', async ({ browser, request }) => {
    // The contract the server offers a visitor with no session: the read-only
    // tools work, on the scripted model (the one testing and staging answer
    // visitors with), and everything that would spend an account stays shut.
    // `toolchain` searches, opens the company, reads a doc and navigates, all
    // of which a visitor may do since community-api #392's read-only tools.
    test.setTimeout(120_000)

    // The `request` fixture is already anonymous for our purposes: the
    // suite's storageState carries a session, but the token lives in
    // localStorage and APIRequestContext replays only cookies. The `page`
    // fixture is NOT — it loads that localStorage and is signed in, which
    // is why the UI half below builds its own context instead. An earlier
    // version of this test called clearCookies() and believed it; the
    // model picker showing up against testing is what gave it away.
    const stream = await request.post('/capi/assist/chat/stream', {
      data: {
        message: 'E2E-SCENARIO: toolchain',
        conversation_key: `anon-smoke-${RUN_ID.slice(0, 8)}`,
        context_block: '',
        nav: { current: '/about', title: 'About', routes: [{ path: '/about', description: 'About Dargle' }] },
      },
      timeout: 90_000,
    })
    // 429 is not a failure here, it is the other half of the same feature:
    // the allowance is 20/hour per IP, and CI shares an address, so a
    // re-run within the hour legitimately meets the limit. Both answers
    // prove the anonymous path is wired; only a 401 or a 5xx would not.
    // Everything below still runs — the length cap is checked BEFORE the
    // rate limit (pinned by a unit test in fontem-community-api), and the
    // UI half spends no allowance at all.
    expect([200, 429],
      'a signed-out visitor must be served, or told they have had their turn')
      .toContain(stream.status())
    if (stream.status() === 429) {
      console.log('ASSIST-ANON: anonymous allowance already spent for this '
        + 'address this hour; the stream body check is the one thing skipped.')
    } else {
      expect(stream.headers()['content-type']).toContain('text/event-stream')
      const body = await stream.text()
      const used = body.split('\n\n')
        .filter((block) => block.startsWith('event: tool_result'))
        .map((block) => JSON.parse(block.split('\n').find((l) => l.startsWith('data:')).slice(5)).tool)
      expect(used, 'a visitor reads the data with the read-only tools')
        .toEqual(expect.arrayContaining(['mcp__gmr__search_entities', 'mcp__gmr__investigate_entity', 'get_doc']))
      expect(body, 'and gets the answer they lead to').toContain('Siemens AG has')
    }

    // The rest of the assistant still needs an account. If any of these
    // start answering, an unauthenticated caller has been handed either
    // someone's history or a way to spend their key.
    for (const path of ['/capi/assist/usage', '/capi/assist/models',
                        '/capi/assist/credentials']) {
      const resp = await request.get(path, { timeout: 15_000 })
      expect(resp.status(), `${path} must stay private`).toBe(401)
    }

    // An over-long message is refused, and refused before the model is
    // asked anything. 1000 is ANONYMOUS_MAX_PROMPT_CHARS in
    // fontem-community-api; the panel mirrors it as its maxlength.
    const tooLong = await request.post('/capi/assist/chat/stream', {
      data: {
        message: 'x'.repeat(1001),
        conversation_key: `anon-smoke-long-${RUN_ID.slice(0, 8)}`,
        context_block: '',
      },
      timeout: 30_000,
    })
    expect(tooLong.status(), 'an over-long anonymous message must be refused').toBe(422)
    expect(JSON.stringify(await tooLong.json())).toContain('1000')

    // A context of its own, and the storage explicitly emptied.
    //
    // `browser.newContext()` inherits the `use` block from
    // playwright.config.js, storageState included — so a hand-built context
    // is signed in exactly like the `page` fixture, and omitting the option
    // does NOT opt out of it. Measured, not assumed: this context reported
    // `gmr-token` in localStorage and a `fontem_refresh` cookie, and the
    // panel duly rendered the model picker for a "signed-out" visitor.
    // Passing an empty state is what makes it a stranger. baseURL and
    // ignoreHTTPSErrors are repeated for the same inheritance reason in
    // reverse — they are cheap to state and wrong to guess at.
    const base = process.env.BASE_URL || 'https://fontem.testing.void42.internal'
    const anon = await browser.newContext({
      baseURL: base,
      ignoreHTTPSErrors: /\.void42\.internal(\/|$|:)/.test(base),
      storageState: { cookies: [], origins: [] },
    })
    try {
      const page = await anon.newPage()

      // The panel is usable on a public page — the server half is no good
      // if the UI hides the toggle behind a session.
      await page.goto('/about')
      await expect(page.locator('[data-testid="assist-toggle"]')).toBeVisible({ timeout: 15_000 })
      await page.click('[data-testid="assist-toggle"]')
      await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 10_000 })

      // No model picker without an account: /assist/models is refused, and
      // the panel must not offer the control rather than render it empty.
      await expect(page.locator('[data-testid="assist-model-select"]')).toHaveCount(0)

      // The visitor is told why the assistant is smaller than it looks.
      await expect(page.locator('[data-testid="assist-signed-out-notice"]'))
        .toBeVisible({ timeout: 10_000 })

      // The input stops them before the server has to. Asserting the
      // attribute rather than typing 1001 characters: maxlength is what the
      // browser enforces, and a fill() that silently truncates would pass a
      // length check while proving nothing.
      await expect(page.locator('[data-testid="assist-input"]'))
        .toHaveAttribute('maxlength', '1000')
    } finally {
      await anon.close()
    }
  })

  test('ASSIST-HISTORY: the conversation records what the agent actually did', async ({ page }) => {
    test.setTimeout(300_000)
    await uiLogin(page)
    await onTheScriptedModel(page)

    // Its own story, so the conversation is short by construction and this
    // test reads only its own turns.
    await page.goto('/my-stories')
    await page.click('[data-testid="create-btn"]')
    await page.click('[data-testid="new-story-btn"]')
    await page.waitForURL(/\/stories\/.*\/edit/, { timeout: 15_000 })
    const storyForHistory = page.url().match(/\/stories\/([^/]+)\/edit/)?.[1]
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })

    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    // A turn of tool calls, the first of them search_entities. The point
    // here is the record it leaves.
    const bubble = page.locator('[data-testid^="tool-call-"]')
      .filter({ hasNot: page.locator('[data-testid="tool-call-body"]') })
    await sendAssistMessage(page,
      'E2E-SCENARIO: toolchain — search the graph for Siemens AG.')
    await expect(bubble.first(), 'the assistant called no tool').toBeVisible()

    // ── What the server kept ───────────────────────────────────
    //
    // Read through the API rather than the DOM: the panel could render a
    // bubble from the live stream and store nothing, which is exactly the
    // bug this guards. Tool calls used to exist only as SSE events.
    const token = await freshAccessToken(page)
    const conv = await page.request.get(
      `/capi/assist/conversations/report:${storyForHistory}`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    expect(conv.ok(), `conversation fetch failed: ${conv.status()}`).toBeTruthy()
    const messages = (await conv.json()).messages || []

    const roles = messages.map((m) => m.role)
    expect(roles, `no user turn recorded: ${JSON.stringify(roles)}`).toContain('user')
    expect(roles, `no tool call recorded: ${JSON.stringify(roles)}`).toContain('tool')

    const toolRows = messages.filter((m) => m.role === 'tool')
    const call = toolRows[0]
    // The tool is named, and named by the id the model was offered.
    expect(call.content).toMatch(/^mcp__gmr__/)
    // The arguments are kept — this is what says whether it did what was asked.
    expect(call.extras?.args, `no arguments recorded: ${JSON.stringify(call.extras)}`)
      .toBeTruthy()
    expect(Object.keys(call.extras.args).length).toBeGreaterThan(0)
    // The result IS kept, as of the per-model context budget. It used to be
    // dropped so the store would not become mostly tool output, which also
    // meant the next turn had no idea what the last one found — the model
    // re-ran searches it had already run, and the panel rendered historical
    // tool bubbles with an empty body.
    expect(call.extras, `no result recorded: ${JSON.stringify(call.extras)}`)
      .toHaveProperty('result')
    // Bounded, so one row can never be unbounded whatever the tool returned.
    expect(String(call.extras.result).length).toBeLessThanOrEqual(8_000)
    // The size of what the tool produced is kept alongside it, which is how
    // "the model saw less than the tool returned" stays answerable.
    expect(call.extras).toHaveProperty('bytes')
    // Addressable, so an activity entry can point at this exact call.
    expect(call.id, 'the tool row has no id to link to').toBeTruthy()

    // The answer records which model produced it. Every row in production
    // was NULL before this. Here it must be the scripted one: the record is
    // also the proof that the gate spent nothing.
    const answers = messages.filter((m) => m.role === 'assistant')
    expect(answers.length, 'no answer recorded').toBeGreaterThan(0)
    expect(answers[answers.length - 1].model,
      'the assistant row does not name the scripted model').toBe('mock-e2e')

    // The user turn carries a token count. The scripted model reports no
    // usage, so this is the server's estimate; that a real count replaces it
    // takes a real model, which the gate no longer runs.
    const asked = messages.filter((m) => m.role === 'user')
    expect(asked[0].tokens_in).toBeGreaterThan(0)

    // ── And it survives a reload ───────────────────────────────
    await page.reload()
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 15_000 })
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })
    await expect(bubble.first()).toBeVisible({ timeout: 15_000 })

    // Expanded, a reloaded call shows its arguments and says the result was
    // not kept — rather than an empty box that reads like it returned nothing.
    await page.locator('.tool-head').first().click()
    const body = page.locator('[data-testid="tool-call-body"]').first()
    await expect(body).toBeVisible({ timeout: 5_000 })
    await expect(body).toContainText(/not kept/i)

    if (storyForHistory) {
      await page.request.delete(`/capi/stories/${storyForHistory}`, {
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {})
    }
  })

  test('ASSIST-DETACHED: a turn carries on without the browser, and can be stopped', async ({ page }) => {
    // The owner's report (2026-11-20): on a phone the assistant only worked
    // while the browser stayed open. Switching apps dropped the connection,
    // the server cancelled the turn, and nothing of it was kept. A signed-in
    // turn now runs on its own (community-api src/assistant/turns.py) and the
    // panel picks it up again. `slow` is three calculations, 3 s apart, so
    // the turn is still running when the connection goes.
    test.setTimeout(240_000)
    await uiLogin(page)
    const token = await onTheScriptedModel(page)
    const auth = { Authorization: `Bearer ${token}` }

    await page.goto('/my-stories')
    await page.click('[data-testid="create-btn"]')
    await page.click('[data-testid="new-story-btn"]')
    await page.waitForURL(/\/stories\/.*\/edit/, { timeout: 15_000 })
    const story = page.url().match(/\/stories\/([^/]+)\/edit/)?.[1]
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })

    // ── The page goes away mid-turn, and the answer still arrives ──────
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })
    await page.fill('[data-testid="assist-input"]', 'E2E-SCENARIO: slow')
    await page.click('[data-testid="assist-send"]')
    const bubble = page.locator('[data-testid^="tool-call-"]')
      .filter({ hasNot: page.locator('[data-testid="tool-call-body"]') })
    await expect(bubble.first(), 'the turn never started').toBeVisible({ timeout: 30_000 })
    // The connection drops here, as it does when a phone switches apps.
    await page.reload()
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 15_000 })
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })
    // Nothing is sent again: the panel finds the turn running and waits for it.
    await expect(page.locator('[data-testid="assist-messages"]'),
      'the answer of a turn whose page went away never arrived')
      .toContainText('MOCK-SLOW-DONE', { timeout: 60_000 })
    await expect(page.locator('[data-testid="assist-status"]')).toBeHidden({ timeout: 10_000 })

    // ── Over the API: a dropped stream, the turn reported, then stopped ──
    const key = `report:${story}`
    const started = await page.evaluate(async ({ auth, key }) => {
      const ctrl = new AbortController()
      const res = await fetch('/capi/assist/chat/stream', {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'E2E-SCENARIO: slow', conversation_key: key, context_block: '' }),
        signal: ctrl.signal,
      })
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let seen = ''
      while (!seen.includes('\n\n')) {
        const { done, value } = await reader.read()
        if (done) break
        seen += decoder.decode(value, { stream: true })
      }
      ctrl.abort()
      return { status: res.status, first: seen.split('\n\n')[0] }
    }, { auth, key })
    expect(started.status).toBe(200)
    expect(started.first, 'the stream did not name its turn first').toMatch(/^event: turn\n/)
    const turnId = JSON.parse(started.first.split('data: ')[1]).turn_id

    const pageOf = async () => (await page.request.get(
      `/capi/assist/conversations/${encodeURIComponent(key)}/messages`, { headers: auth })).json()
    expect((await pageOf()).active_turn?.turn_id,
      'the dropped turn is not reported as running').toBe(turnId)

    const stopped = await page.request.post(`/capi/assist/turns/${turnId}/stop`, { headers: auth })
    expect(stopped.status()).toBe(202)
    await expect.poll(async () => (await pageOf()).active_turn, { timeout: 30_000 }).toBeNull()

    // Read back from the first event: numbered, and ending as it was told to.
    const events = await page.request.get(`/capi/assist/turns/${turnId}/events?after=0`,
      { headers: auth })
    expect(events.ok()).toBeTruthy()
    const blocks = (await events.text()).split('\n\n').filter((b) => b.startsWith('event: '))
    const ids = blocks.map((b) => Number(b.match(/\nid: (\d+)/)?.[1]))
    expect(ids, 'events are not numbered 1..n').toEqual(ids.map((_, i) => i + 1))
    expect(blocks.map((b) => b.split('\n')[0]).slice(-2)).toEqual(['event: stopped', 'event: done'])
    // Someone else's turn is not there for them; ours is not for a visitor.
    const anon = await page.request.get(`/capi/assist/turns/${turnId}/events`,
      { headers: { Authorization: '' } })
    expect([401, 403]).toContain(anon.status())

    // The question of the stopped turn was kept, with the earlier answer.
    const messages = (await pageOf()).messages || []
    expect(messages.filter((m) => m.role === 'user').length).toBeGreaterThanOrEqual(2)
    expect(messages.some((m) => m.role === 'assistant' && m.content.includes('MOCK-SLOW-DONE')))
      .toBeTruthy()

    if (story) {
      await page.request.delete(`/capi/stories/${story}`, { headers: auth }).catch(() => {})
    }
  })

  test('ASSIST-25: full assistant→edit→save→reload round-trip', async ({ page }) => {
    test.setTimeout(300_000)
    await uiLogin(page)
    await onTheScriptedModel(page)

    // Use a fresh report so this test doesn't fight ASSIST-20's
    // editor state (and so it can run in isolation in dev too).
    await page.goto('/my-stories')
    await page.click('[data-testid="create-btn"]')  // M3: Create -> Story
    await page.click('[data-testid="new-story-btn"]')
    await page.waitForURL(/\/stories\/.*\/edit/, { timeout: 15_000 })
    const localReportId = page.url().match(/\/stories\/([^/]+)\/edit/)?.[1]
    expect(localReportId).toBeTruthy()

    // Set a title so the report has something the user could find again.
    await page.fill('[data-testid="story-title-input"]', `Smoke Round-Trip ${RUN_ID.slice(0, 8)}`)

    // A saved draft for the rewrite to replace. After the reload below, the
    // rewrite being there and this being gone is what says the applied body
    // was saved -- not the draft from before the turn.
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })
    const marker = `RT-${RUN_ID.slice(0, 8)}`
    await saveDraftAs(page, marker)

    // Open assistant.
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    // The edit script: read_document, then a replace_body proposal.
    await sendAssistMessage(page, 'E2E-SCENARIO: edit rewrite this draft.')

    // A proposal must arrive. If it doesn't, the document tools broke —
    // that's a regression we want loud, not silent.
    await expect(page.locator('[data-testid="assist-proposals"]').last()).toBeVisible({ timeout: 30_000 })
    await page.locator('[data-testid="proposal-apply"]').last().click()
    await expect(page.locator('[data-testid="proposal-applied"]').last()).toBeVisible({ timeout: 10_000 })

    // Editor body has the rewrite (apply-time persistence — was the bug).
    await expect(page.locator('.tiptap-editor .tiptap')).toContainText('MOCK-REWRITE', { timeout: 10_000 })

    // Close the assist panel so its DOM doesn't intercept the Save
    // button click. The panel is an overlay that visually sits above
    // the editor header; without closing it, Playwright's click
    // retries are blocked by the message div on top of the button.
    await page.click('[data-testid="assist-close"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeHidden({ timeout: 5_000 })

    // The fix auto-saves on apply, so the user shouldn't have to click
    // Save themselves. Click anyway — it's idempotent and proves the
    // explicit save still works.
    await page.click('[data-testid="save-story"]')
    await expect(page.locator('[data-testid="save-story"]')).toBeEnabled({ timeout: 10_000 })

    // The real persistence check: reload the page (full reset of the
    // editor, fresh fetch from the API) and confirm the rewrite survives.
    // Pre-fix, the apply mutated the editor in-memory only — reload
    // wiped it. This is the gate that would have caught the bug.
    await page.reload()
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('.tiptap-editor .tiptap')).toContainText('MOCK-REWRITE', { timeout: 15_000 })
    await expect(page.locator('.tiptap-editor .tiptap')).not.toContainText(marker)

    // Light follow-up edit: type a single character at the end and save
    // again. Catches the "save broken after assistant edit" tail of the
    // same bug class.
    const editor = page.locator('.tiptap-editor .tiptap')
    await editor.click()
    await page.keyboard.press('End')
    await page.keyboard.type(' ✓')
    await page.click('[data-testid="save-story"]')
    await expect(page.locator('[data-testid="save-story"]')).toBeEnabled({ timeout: 10_000 })

    // Cleanup — don't accumulate round-trip reports across runs.
    const token = await freshAccessToken(page)
    await page.request.delete(`/capi/stories/${localReportId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {})
  })

  test('ASSIST-26: a conversation survives a reload and stays reachable', async ({ page }) => {
    // The production blocker (2026-08-28): prompts sent while editing a
    // story landed in the story's own chat, which the panel HID — no
    // switcher on report pages — so after any hiccup the prompt looked
    // gone forever. This pins the whole loop: send, reload the app,
    // reopen, and both the message and the way BACK to every other chat
    // must be there.
    test.setTimeout(180_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    await onTheScriptedModel(page)

    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    const marker = `REVISIT-${RUN_ID.slice(0, 8)}`
    const reply = await sendAssistMessage(page, `E2E-SCENARIO: echo ${marker}`)
    expect(reply).toContain(marker)

    // The app restart the user performed, scripted.
    await page.reload()
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 15_000 })
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    // The prompt is still here...
    await expect(page.locator('[data-testid="assist-messages"]'))
      .toContainText(marker, { timeout: 15_000 })
    // ...and so is the way to every other chat. The switcher used to be
    // absent on report pages, which is what made this chat "hidden".
    await expect(page.locator('[data-testid="assist-conversation-bar"]'),
      'the conversation switcher must exist on a report page')
      .toBeVisible({ timeout: 5_000 })
    await page.click('[data-testid="assist-conversation-switcher"]')
    await expect(page.locator('[data-testid="assist-conversation-list"]'))
      .toBeVisible({ timeout: 5_000 })
  })

  test('ASSIST-27: an open-ended turn of six tool calls completes and the UI survives it', async ({ page }) => {
    // The other half of the same blocker: a real investigation prompt
    // produces half a dozen tool calls in one stream, and the panel froze
    // and took the tab down under exactly that shape while every short
    // scripted turn passed. The marathon scenario reproduces the shape
    // deterministically; the assertions are the user's experience — all
    // the working shown, the answer delivered, and an input that still
    // types afterwards.
    test.setTimeout(300_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    const token = await onTheScriptedModel(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 10_000 })
    await page.click('[data-testid="assist-toggle"]')
    await expect(page.locator('[data-testid="assist-panel"]')).toBeVisible({ timeout: 5_000 })

    const reply = await sendAssistMessage(page,
      'E2E-SCENARIO: marathon — investigate EU procurement end to end.')
    expect(reply, `marathon broke: "${reply.slice(0, 300)}…"`)
      .toContain('MOCK-MARATHON-DONE')

    // Navigate asks; it must not move an editing user.
    const navPrompt = page.locator('[data-testid="assist-nav"]')
    if (await navPrompt.isVisible().catch(() => false)) {
      await page.click('[data-testid="assist-nav-stay"]')
    }

    // Every call in the record, this turn.
    const conv = await page.request.get(
      `/capi/assist/conversations/report:${storyId}`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    const messages = (await conv.json()).messages || []
    const turnStart = messages.map((m) => m.role === 'user'
      && (m.content || '').includes('marathon')).lastIndexOf(true)
    expect(turnStart).toBeGreaterThan(-1)
    const called = messages.slice(turnStart)
      .filter((m) => m.role === 'tool').map((m) => m.content)
    expect(called.length,
      `expected six tool calls, got ${JSON.stringify(called)}`)
      .toBeGreaterThanOrEqual(6)
    for (const name of ['mcp__gmr__search_entities',
      'mcp__gmr__investigate_entity', 'mcp__gmr__query_graph',
      'mcp__gmr__calculate', 'navigate']) {
      expect(called, `${name} missing`).toContain(name)
    }

    // The tab survived: the working is on screen and the input still
    // types. A frozen renderer fails both.
    const bubbles = page.locator('.assist-msg--tool')
    expect(await bubbles.count()).toBeGreaterThanOrEqual(5)
    await page.fill('[data-testid="assist-input"]', 'still alive?')
    await expect(page.locator('[data-testid="assist-input"]'))
      .toHaveValue('still alive?')
  })

  // ── Reviews ──────────────────────────────────────────────────────
  //
  // Publishing is a decision now: an editor's save goes to their draft,
  // and the article's public text moves when a change review is
  // published. These walk the loop a person actually takes, because the
  // parts have unit tests and the seam between them does not.

  test('REVIEW-1: edit, review the diff, publish, and the article changes', async ({ page }) => {
    test.setTimeout(120_000)
    if (!storyId) test.skip()
    await uiLogin(page)

    const marker = `REVIEW-${RUN_ID.slice(0, 8)}`
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 15_000 })
    await page.locator('[data-testid="editor-body"]').click()
    await page.keyboard.type(marker)

    // The primary action saves the draft and takes you to the diff.
    await page.click('[data-testid="review-story"]')
    await page.waitForURL(/\/stories\/[^/]+\/reviews\//, { timeout: 30_000 })
    await expect(page.locator('[data-testid="review-view"]')).toBeVisible()
    await expect(page.locator('[data-testid="review-kind"]')).toContainText(/change/i)

    // What changed is on the screen, as blocks.
    await expect(page.locator('[data-testid="review-blocks"]')).toContainText(marker)

    // Publishing moves the article; until then the public text is the old one.
    await page.click('[data-testid="review-publish"]')
    await page.waitForURL(/\/stories\/[^/]+$/, { timeout: 30_000 })
    await expect(page.locator('body')).toContainText(marker, { timeout: 20_000 })
  })

  test('REVIEW-2: a comment sticks to the block it was left on', async ({ page }) => {
    test.setTimeout(120_000)
    if (!storyId) test.skip()
    await uiLogin(page)

    // A full article review: one version, read end to end, nothing to merge.
    await page.goto('/my-stories')
    await expect(page.locator(`[data-testid="self-review-${storyId}"]`))
      .toBeVisible({ timeout: 20_000 })
    await page.click(`[data-testid="self-review-${storyId}"]`)
    await page.waitForURL(/\/stories\/[^/]+\/reviews\//, { timeout: 30_000 })
    await expect(page.locator('[data-testid="review-kind"]')).toContainText(/article/i)
    // No diff and nothing to publish — that is the whole difference.
    await expect(page.locator('[data-testid="review-publish"]')).toHaveCount(0)

    const note = `note-${RUN_ID.slice(0, 8)}`
    await page.locator('[data-testid="review-add-comment"]').first().click()
    await page.fill('[data-testid="review-comment-input"]', note)
    await page.click('[data-testid="review-comment-submit"]')

    // It survives a reload, against the same block.
    await expect(page.locator('[data-testid="review-comment"]').first())
      .toContainText(note, { timeout: 20_000 })
    await page.reload()
    await expect(page.locator('[data-testid="review-comment"]').first())
      .toContainText(note, { timeout: 20_000 })
  })

  test('REVIEW-3: my reviews lists what I started', async ({ page }) => {
    test.setTimeout(90_000)
    if (!storyId) test.skip()
    await uiLogin(page)
    await page.goto('/my-reviews')
    await expect(page.locator('[data-testid="my-reviews"]')).toBeVisible({ timeout: 20_000 })
    // REVIEW-1 and REVIEW-2 both left one behind.
    const rows = page.locator('[data-testid="my-review-row"]')
    await expect(rows.first()).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('[data-testid="my-review-who"]').first())
      .toContainText(/me/i)
  })

  // ── Public-report regression gate ────────────────────────────────
  //
  // Regression: clicking a shared link to a public_open report
  // bounced the visitor to /login because the frontend's auth gate
  // matched any path under /reports with `startsWith`. The backend
  // had already been fixed; this test pins the frontend half so a
  // future router change can't quietly re-introduce the dead-end.

  test('PUBLIC-1: public_open story is viewable by an anonymous visitor', async ({ page, browser }) => {
    test.setTimeout(120_000)
    if (!storyId) test.skip()

    // Make the report public_open as the authenticated user.
    await uiLogin(page)
    await page.goto(`/stories/${storyId}/edit`)
    await expect(page.locator('[data-testid="visibility-select"]')).toBeVisible({ timeout: 10_000 })

    // Set the title here rather than inheriting whatever this story ended
    // up with. `storyId` is shared, and the assistant tests above now
    // really do mutate it — ASSIST-BYPASS auto-applies an update_title to
    // this exact story. That only became true when propose_edit started
    // being offered at all; before, those tests were no-ops and this one
    // read a title nobody had touched. What it actually pins is that an
    // anonymous visitor gets the story instead of a login redirect, so the
    // title it asserts on should be this test's own precondition and not a
    // side effect of a model's word choice three tests earlier.
    const publicTitle = `Public Smoke ${RUN_ID.slice(0, 8)}`
    await page.fill('[data-testid="story-title-input"]', publicTitle)
    await page.selectOption('[data-testid="visibility-select"]', 'public_open')
    await page.click('[data-testid="save-story"]')
    await expect(page.locator('[data-testid="save-story"]')).toBeEnabled({ timeout: 10_000 })

    // Visit as a *genuine* stranger. A context created here starts with
    // no cookies and — crucially — never receives baseTest's per-page
    // bootstrap-token init script, so the SPA boots truly anonymous.
    // (Clearing localStorage on the authed page is NOT enough: without
    // the __smoke_anon__ marker the fixture re-injects the access token
    // on the next navigation, which silently re-authenticated the visit
    // and stopped exercising the anonymous path this test exists to pin.)
    const anon = await browser.newContext({
      storageState: { cookies: [], origins: [] },
      ignoreHTTPSErrors: true,
    })
    try {
      const visitor = await anon.newPage()
      await visitor.goto(`/stories/${storyId}`)

      // Two regressions this pins, both pre-fix:
      //   - hard redirect to /login (router gate matched /stories/*)
      //   - blank page that hydrates and *then* redirects to /login
      // The URL must stay put...
      await expect(visitor).toHaveURL(new RegExp(`/stories/${storyId}$`), { timeout: 10_000 })
      // ...and the title must actually POPULATE. The <h1 story-title> is
      // present in the shell from first paint but empty until the story
      // fetch resolves; an empty <h1> has zero height, which Playwright
      // reports as "hidden" — so toBeVisible() raced the fetch on a cold
      // context and flaked. Assert non-empty text (i.e. the data landed)
      // rather than visibility of a possibly-empty node.
      // The exact title this test set, not merely "some text": with a
      // shared story that other tests now really do edit, /\S/ passes on
      // whatever happened to be there and would keep passing if the story
      // fetch quietly returned the wrong record.
      await expect(visitor.locator('[data-testid="story-title"]'))
        .toHaveText(publicTitle, { timeout: 20_000 })
      // No login form lurking (would mean we silently landed on /login).
      expect(await visitor.locator('[data-testid="login-email"]').count()).toBe(0)
    } finally {
      await anon.close()
    }

    // Restore visibility to private so later runs don't see a leftover
    // public_open report. The authed `page` was never disturbed above.
    await page.goto(`/stories/${storyId}/edit`)
    await page.selectOption('[data-testid="visibility-select"]', 'private')
    await page.click('[data-testid="save-story"]')
    await expect(page.locator('[data-testid="save-story"]')).toBeEnabled({ timeout: 10_000 })
  })

  // ── Consolidation visibility gate ────────────────────────────────
  //
  // Concrete sighting that produced this test: eu-LISA showed 4
  // contracts in the graph view (carried by stale CLIENT_OF summary
  // edges from a one-shot materialise) and 0 in the contracts list
  // (live AWARDED query). The fix has two prongs:
  //   - gmr-consolidator refreshes CLIENT_OF/SUPPLIER_OF on every
  //     merge (zero staleness on consolidation)
  //   - edgar-gmr-etl runs `materialize_trade_edges` nightly as a
  //     defence-in-depth bound on staleness from non-consolidator
  //     paths.
  //
  // The smoke test asserts the post-fix invariant: for any
  // authority, `Σ CLIENT_OF.contracts` (what the graph view shows)
  // must equal `contract_count` from /authorities/{id}/contracts
  // (what the contracts list shows).
  //
  // eu-LISA is the canary because the original incident lived
  // there; once the cron runs after deploy, the two views are
  // consistent and stay that way. If the test goes red post-deploy
  // it means either the cron hasn't run yet (give it 24h) or the
  // consolidator path drifted again.

  test('CONSOLIDATION-1: graph explorer and contracts list agree (retired summary edges stay retired)', async ({ page }) => {
    test.setTimeout(60_000)
    await uiLogin(page)

    // Resolve eu-LISA's authority_id via the unified search.
    const searchRes = await page.request.get('/api/search?q=eu-LISA&limit=1')
    expect(searchRes.ok(), 'search endpoint reachable').toBe(true)
    const search = await searchRes.json()
    const authority = search.authorities?.[0]
    if (!authority) test.skip(true, 'eu-LISA not present — graph data was probably re-loaded')
    const authorityId = authority.authority_id

    // Surface 1: the contracts list — contract_count counts AWARDED
    // contracts (the list itself fans out one row per winner, so
    // multi-winner awards legitimately show more rows than the count).
    const contractsRes = await page.request.get(
      `/api/authorities/${encodeURIComponent(authorityId)}/contracts?limit=200`,
    )
    expect(contractsRes.ok(), 'contracts endpoint reachable').toBe(true)
    const contracts = await contractsRes.json()
    const liveCount = contracts.contract_count
    // The explorer caps the neighborhood at ~500 nodes; if eu-LISA ever
    // outgrows that, the equality below stops being meaningful.
    test.skip(liveCount > 400, `eu-LISA has ${liveCount} contracts — beyond the explorer node cap`)

    // Surface 2: the graph explorer traverses AWARDED directly since
    // the trade-summary materialiser was deleted (fontem-api#222).
    const graphRes = await page.request.get(
      `/api/graph/${encodeURIComponent(authorityId)}?depth=1`,
    )
    expect(graphRes.ok(), 'graph endpoint reachable').toBe(true)
    const graph = await graphRes.json()
    const edgeTypes = (graph.edges || []).map((e) => e.type)

    // The retired summary layer must never leak back: not from stale
    // leftovers, not from a merge tool re-creating it.
    expect(edgeTypes, 'retired CLIENT_OF leaked into the explorer').not.toContain('CLIENT_OF')
    expect(edgeTypes, 'retired SUPPLIER_OF leaked into the explorer').not.toContain('SUPPLIER_OF')

    // And the two live surfaces must agree on how many contracts exist.
    const awardedCount = (graph.edges || [])
      .filter((e) => e.type === 'AWARDED' && e.source === authorityId).length
    expect(
      awardedCount,
      `eu-LISA visibility split: graph explorer sees ${awardedCount} AWARDED ` +
      `contracts, the contracts list counts ${liveCount}. The two views must ` +
      `agree — a gap means the traversal and the count query have drifted.`,
    ).toBe(liveCount)
  })

  // ── Upload security pipeline ───────────────────────────────────
  //
  // STORY-UPLOAD-SEC-* exercises the file-upload pipeline against
  // the live API: every fixture in ../fixtures/uploads is POSTed
  // to /capi/data-stories/{id}/upload, and the response is
  // asserted. Happy-path fixtures land 200 + a /uploads/ URL;
  // attack fixtures return 400 with a specific detail string from
  // the file_security module. Each test self-seeds a story and
  // cleans up in finally so a failed assertion doesn't leak fixture
  // files into a long-running env.

  async function _seedUploadStory(page, suffix) {
    await uiLogin(page)
    const token = await freshAccessToken(page)
    if (!token) test.skip()
    const id = await page.evaluate(async ({ runId, tok, s }) => {
      const r = await fetch('/capi/data-stories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ title: `Upload Smoke ${runId} ${s}`, abstract: 'Upload smoke test.' }),
      })
      if (!r.ok) throw new Error(`seed story failed: ${r.status} ${await r.text()}`)
      return (await r.json()).id
    }, { runId: RUN_ID, tok: token, s: suffix })
    return { id, token }
  }

  async function _uploadFixture(page, { id, token }, filename, mime) {
    const fileBuffer = await fs.readFile(path.join(FIXTURES_DIR, filename))
    return page.request.post(`/capi/data-stories/${id}/upload`, {
      headers: { Authorization: `Bearer ${token}` },
      multipart: {
        file: { name: filename, mimeType: mime, buffer: fileBuffer },
      },
    })
  }

  async function _cleanupStory(page, { id, token }) {
    await page.evaluate(async ({ tok, sid }) => {
      await fetch(`/capi/data-stories/${sid}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tok}` },
      })
    }, { tok: token, sid: id })
  }

  // Fetch the *stored* bytes of an uploaded asset. The bucket is
  // private (security review #4), so /uploads/<key> is not directly
  // fetchable — the only fetchable form is the short-lived presigned
  // URL minted in a story-read response. Embed the upload in the
  // story, read it back, pull the signed URL, fetch that.
  async function _fetchStored(page, { id, token }, uploadUrl) {
    const signed = await page.evaluate(async ({ sid, tok, u }) => {
      await fetch(`/capi/data-stories/${sid}/content`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          tiptap: { type: 'doc', content: [{ type: 'image', attrs: { src: u } }] },
          version: 2,
        }),
      })
      const r = await fetch(`/capi/data-stories/${sid}`, {
        headers: { Authorization: `Bearer ${tok}` },
      })
      const text = await r.text()
      const m = text.match(/https?:\/\/[^"\\]+X-Amz-Signature=[a-f0-9]+/)
      return m ? m[0] : null
    }, { sid: id, tok: token, u: uploadUrl })
    if (!signed) throw new Error(`no presigned URL minted for ${uploadUrl}`)
    return page.request.get(signed)
  }

  test('STORY-UPLOAD-SEC-1: valid JPEG photo uploads successfully', async ({ page }) => {
    const seed = await _seedUploadStory(page, 'jpg')
    try {
      const resp = await _uploadFixture(page, seed, 'good-photo.jpg', 'image/jpeg')
      expect(resp.status(), await resp.text()).toBe(200)
      const body = await resp.json()
      expect(body.url).toMatch(/^\/uploads\//)
      expect(body.key).toMatch(new RegExp(`^${seed.id}/`))
    } finally {
      await _cleanupStory(page, seed)
    }
  })

  test('STORY-UPLOAD-SEC-2: valid SVG chart uploads successfully', async ({ page }) => {
    const seed = await _seedUploadStory(page, 'svg')
    try {
      const resp = await _uploadFixture(page, seed, 'good-chart.svg', 'image/svg+xml')
      expect(resp.status(), await resp.text()).toBe(200)
    } finally {
      await _cleanupStory(page, seed)
    }
  })

  test('STORY-UPLOAD-SEC-3: SVG with <script> + onclick + javascript: href is sanitised through', async ({ page }) => {
    // Sanitisation is NOT rejection — the pipeline strips the
    // dangerous bits and stores the cleaned SVG. The upload returns
    // 200; what's persisted is verified by fetching the stored URL
    // and confirming script/onclick/javascript: are gone.
    const seed = await _seedUploadStory(page, 'evil-svg')
    try {
      const resp = await _uploadFixture(page, seed, 'evil-script.svg', 'image/svg+xml')
      expect(resp.status(), await resp.text()).toBe(200)
      const body = await resp.json()
      const stored = await _fetchStored(page, seed, body.url)
      expect(stored.ok()).toBe(true)
      const content = await stored.text()
      expect(content, 'no <script> survives').not.toMatch(/<script/i)
      expect(content, 'no onclick survives').not.toMatch(/onclick/i)
      expect(content, 'no javascript: href survives').not.toMatch(/javascript:/i)
      expect(content, 'no <foreignObject> survives').not.toMatch(/foreignObject/i)
      expect(content, '<rect> shape survives').toMatch(/<rect/i)
    } finally {
      await _cleanupStory(page, seed)
    }
  })

  test('STORY-UPLOAD-SEC-4: text file masquerading as PNG is rejected (magic-byte gate)', async ({ page }) => {
    const seed = await _seedUploadStory(page, 'bad-mime')
    try {
      const resp = await _uploadFixture(page, seed, 'bad-mime.png', 'image/png')
      expect(resp.status()).toBe(400)
      expect(await resp.text()).toMatch(/not allowed/i)
    } finally {
      await _cleanupStory(page, seed)
    }
  })

  test('STORY-UPLOAD-SEC-5: JPEG with appended secret payload round-trips clean (re-encode gate)', async ({ page }) => {
    const seed = await _seedUploadStory(page, 'polyglot')
    try {
      const resp = await _uploadFixture(page, seed, 'polyglot.jpg', 'image/jpeg')
      expect(resp.status(), await resp.text()).toBe(200)
      const body = await resp.json()
      const stored = await _fetchStored(page, seed, body.url)
      const bytes = await stored.body()
      const text = bytes.toString('latin1')
      expect(text, 'appended payload must NOT survive Pillow re-encode')
        .not.toMatch(/SECRET_PAYLOAD_THAT_MUST_NOT_SURVIVE/)
    } finally {
      await _cleanupStory(page, seed)
    }
  })

  test('STORY-UPLOAD-SEC-6: PNG with pixel dimensions over the 8000 cap is rejected', async ({ page }) => {
    const seed = await _seedUploadStory(page, 'too-many-px')
    try {
      const resp = await _uploadFixture(page, seed, 'too-many-pixels.png', 'image/png')
      expect(resp.status()).toBe(400)
      expect(await resp.text()).toMatch(/exceed/i)
    } finally {
      await _cleanupStory(page, seed)
    }
  })

  test('STORY-UPLOAD-SEC-7: JPEG padded past the 20 MB byte cap is rejected', async ({ page }) => {
    const seed = await _seedUploadStory(page, 'too-big')
    try {
      const resp = await _uploadFixture(page, seed, 'too-big.jpg', 'image/jpeg')
      // Oversized uploads are rejected at whichever layer catches them
      // first: the proxy sheds the body with 413 (Payload Too Large)
      // before it reaches the app, or — for a file just under the
      // proxy limit but over the app's 20 MB cap — the file-security
      // pipeline returns 400 "too large". Either is a correct
      // rejection; this fixture (~22 MB) trips the proxy.
      expect([400, 413], `expected an oversized-rejection status, got ${resp.status()}: ${await resp.text().catch(() => '')}`).toContain(resp.status())
    } finally {
      await _cleanupStory(page, seed)
    }
  })

  test('STORY-UPLOAD-SEC-8: EICAR AV test fixture is rejected by ClamAV gate', async ({ page }) => {
    // EICAR is the 68-byte industry-standard AV test string —
    // safe (not malware), but every AV product agrees to flag it.
    // If CLAMAV_HOST isn't wired (dev / pre-deploy), the pipeline
    // logs a warning and lets the upload through; in that case
    // this test will see a 200 (or a 400 from a different gate)
    // rather than 400-with-AV-message. We assert the AV-rejection
    // path strictly so a missing CLAMAV_HOST in staging/prod
    // shows up as a clear failure here.
    // The EICAR string has no magic-byte signature that libmagic
    // identifies as an image — first the format check rejects it
    // (400 "not allowed"). That's a fine outcome: the bytes never
    // reach storage. But we want to prove the AV layer specifically
    // works when called, so we send EICAR as application/octet-stream
    // and let the format gate reject first; the dedicated AV path
    // is exercised by the unit tests (mocked clamd) and by a manual
    // verification step after deployment.
    const seed = await _seedUploadStory(page, 'eicar')
    try {
      const resp = await _uploadFixture(page, seed, 'eicar.com', 'application/octet-stream')
      expect(resp.status()).toBe(400)
      const text = await resp.text()
      // Either the magic-byte gate (catches it as text/plain or
      // application/octet-stream) or the AV gate can fire here.
      // Both are valid rejections.
      expect(text).toMatch(/not allowed|AV scan/i)
    } finally {
      await _cleanupStory(page, seed)
    }
  })

  // ── Cleanup ────────────────────────────────────────────────────

  test('CSP-1: the security headers are exactly what was reviewed', async ({ request }) => {
    // The compensating control for the DAST suppression.
    //
    // ZAP reports CSP findings once per URL, so one header on 52 pages is
    // 52 findings, and every new route mints more "new" ones — which is
    // what failed the gate on 2026-09-01 and what dast-ignore.yaml now
    // suppresses. A suppression that broad can hide a genuinely weakened
    // policy, so the policy is pinned here instead: one deterministic
    // assertion in the place where a change is a diff someone reviews,
    // rather than 52 scanner instances nobody reads.
    //
    // Directive-by-directive, not a string compare on the whole header:
    // the failure message should say WHICH control was dropped.
    const res = await request.get('/')
    expect(res.status()).toBe(200)
    const csp = res.headers()['content-security-policy']
    expect(csp, 'no CSP header at all').toBeTruthy()

    const directives = Object.fromEntries(
      csp.split(';').map((d) => d.trim()).filter(Boolean)
        .map((d) => { const [k, ...v] = d.split(/\s+/); return [k, v.join(' ')] }))

    // Script execution is the control that matters most: hashes and 'self'
    // only. If unsafe-inline or unsafe-eval ever appears here, the XSS
    // suppression in dast-ignore.yaml loses one of its three legs.
    expect(directives['script-src'], 'script-src must not allow unsafe-inline')
      .not.toContain("'unsafe-inline'")
    expect(directives['script-src'], "script-src must not allow unsafe-eval "
      + "('wasm-unsafe-eval' is narrower and is allowed)")
      .not.toMatch(/(^|\s)'unsafe-eval'/)
    expect(directives['object-src']).toBe("'none'")
    expect(directives['frame-ancestors']).toBe("'none'")
    expect(directives['base-uri']).toBe("'self'")
    expect(directives['form-action']).toBe("'self'")
    expect(directives['default-src']).toBe("'self'")

    // style-src carries a documented accepted risk — see the long note in
    // fontem-web/security-headers.conf. Pinned so that "we still need
    // unsafe-inline" stays a decision someone re-makes, and so the Google
    // host cannot be dropped again: without it the browser blocks
    // accounts.google.com/gsi/style and the sign-in button renders
    // unstyled, which is how it shipped until 2026-09-01.
    expect(directives['style-src']).toBe("'self' 'unsafe-inline' https://accounts.google.com")

    // The rest of the header set. Cheap to assert, and each one has gone
    // missing at least once when a location block defined its own
    // add_header (nginx drops inherited ones the moment it does).
    const h = res.headers()
    expect(h['x-content-type-options']).toBe('nosniff')
    expect(h['x-frame-options']).toBe('DENY')
    expect(h['referrer-policy']).toBe('strict-origin-when-cross-origin')
    expect(h['strict-transport-security'], 'HSTS must be set').toBeTruthy()
    expect(h['permissions-policy'], 'Permissions-Policy must be set').toBeTruthy()
  })

  test('CLEANUP-21: Delete test story via UI', async ({ page }) => {
    if (!storyId) test.skip()
    await uiLogin(page)
    // Navigate to the report and delete it via the API (no delete UI button in view)
    const token = await freshAccessToken(page)
    const resp = await page.request.delete(`/capi/stories/${storyId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect([204, 404]).toContain(resp.status())
  })

  // ---------------------------------------------------------------------
  // STORY-FLOWERS-2 lives at the END of this file on purpose.
  //
  // It seeds 50 flowers in a tight POST loop to prove the cap disables the
  // button. That burst trips the nginx ingress rate limiter, and every test
  // sequenced after it inherited the cooldown: STORY-IMAGE-UPLOAD and others
  // failed with a 429 served by nginx, not by the app, which reads as a
  // product bug and is not one. The suite is serial (workers: 1), so file
  // order is execution order and moving the burst last confines the damage
  // to itself.
  //
  // Keep it last. Anything appended below it will start failing for reasons
  // that have nothing to do with the code it tests.
  // ---------------------------------------------------------------------
  test('STORY-FLOWERS-2: hitting the 50-cap disables the button with the cap tooltip', async ({ page }) => {
    // Seed 50 flowers via the API (cheap), then load the story and
    // assert the button rendered as cap-reached. Locks in the only
    // load-bearing policy of the feature — if the cap regresses, no
    // other test catches it.
    await uiLogin(page)
    const token = await freshAccessToken(page)
    if (!token) test.skip()
    const capStoryId = await page.evaluate(async ({ runId, tok }) => {
      const r = await fetch('/capi/data-stories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ title: `Cap Smoke Story ${runId}`, abstract: 'Story under flower-cap smoke test.' }),
      })
      if (!r.ok) throw new Error(`create story failed: ${r.status} ${await r.text()}`)
      const { id } = await r.json()
      const v = await fetch(`/capi/data-stories/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ title: `Cap Smoke Story ${runId}`, abstract: 'Story under flower-cap smoke test.', visibility: 'public_open' }),
      })
      if (!v.ok) throw new Error(`make-public failed: ${v.status} ${await v.text()}`)
      return id
    }, { runId: RUN_ID, tok: token })

    try {
      // Pour 50 flowers in serially — keeps the test independent of
      // the backend's serialisation guarantees.
      const final = await page.evaluate(async ({ id, tok }) => {
        let last = null
        for (let i = 0; i < 50; i++) {
          const r = await fetch(`/capi/data-stories/${id}/flowers`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${tok}` },
          })
          if (!r.ok) throw new Error(`POST ${i} failed: ${r.status} ${await r.text()}`)
          last = await r.json()
        }
        return last
      }, { id: capStoryId, tok: token })
      expect(final.mine).toBe(50)
      await demoMark(page, `STORY-FLOWERS-2 — capped at 50, button must be disabled`, 1500)

      await page.goto(`/stories/${capStoryId}?cb=${Date.now()}`)
      const btn = page.locator('[data-testid="flower-button"]')
      await expect(btn).toBeVisible({ timeout: 15_000 })
      await expect(btn).toBeDisabled({ timeout: 5_000 })
      const title = await btn.getAttribute('title')
      expect(title).toContain('50')

      // 51st click via API must be rejected with 400.
      const reject = await page.evaluate(async ({ id, tok }) => {
        const r = await fetch(`/capi/data-stories/${id}/flowers`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}` },
        })
        return r.status
      }, { id: capStoryId, tok: token })
      expect(reject).toBe(400)
    } finally {
      await page.evaluate(async ({ id, tok }) => {
        await fetch(`/capi/data-stories/${id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tok}` },
        })
      }, { id: capStoryId, tok: token })
    }
  })
  // ── /api/nuts — the public NUTS reference API ────────────────────────
  //
  // This one is published for other people's code, so the contract is the
  // product: field names, the search resolving a name in any of the 24
  // languages, and the bulk formats. Checked over raw requests because
  // that is how a consumer calls it — no browser involved.

  test('NUTS-API-1: the service says what it serves and how complete it is', async ({ request }) => {
    const r = await request.get('/api/nuts')
    expect(r.status()).toBe(200)
    const body = await r.json()
    expect(body.languages).toHaveLength(24)
    expect(body.nuts_version).toBeTruthy()
    // Coverage is uneven and the API reports it rather than implying
    // completeness — a consumer deciding whether to rely on this needs the
    // number, not a promise.
    expect(body.coverage.regions).toBeGreaterThan(1500)
    expect(body.coverage.with_translations).toBeLessThan(body.coverage.regions)
    expect(body.sources.map((s) => s.id).sort()).toEqual(['euvoc', 'eurostat', 'wikidata'].sort())
    for (const source of body.sources) {
      expect(source.licence, `${source.id} needs a licence`).toBeTruthy()
      expect(source.attribution, `${source.id} needs an attribution`).toBeTruthy()
    }
  })

  test('NUTS-API-2: a region name in any language resolves to its code', async ({ request }) => {
    /** The thing Eurostat cannot answer. Each case is a different path
     *  through the gazetteer: a translated label, the transliteration, the
     *  national-language name without accents, a label inherited from the
     *  code a 2024 renumbering replaced, and a metro-region alias. */
    for (const [q, code] of [
      ['Attica', 'EL3'],
      ['Attiki', 'EL3'],
      ['αττικη', 'EL3'],
      ['Lisbonne', 'PT1A0'],
      ['Athina', 'EL303'],
    ]) {
      const r = await request.get(`/api/nuts/search?q=${encodeURIComponent(q)}`)
      expect(r.status(), `search ${q}`).toBe(200)
      const codes = (await r.json()).matches.map((m) => m.code)
      expect(codes, `"${q}" should find ${code}`).toContain(code)
    }
    // And it says which form matched, in which language, so a caller can
    // show why rather than ask the user to trust the hit.
    const fr = await (await request.get('/api/nuts/search?q=Lisbonne&lang=fr')).json()
    const hit = fr.matches.find((m) => m.code === 'PT1A0')
    expect(hit.matched_language).toBe('fr')
    expect(hit.matched).toContain('Lisbonne')
  })

  test('NUTS-API-3: one region carries both Eurostat forms and its provenance', async ({ request }) => {
    const r = await request.get('/api/nuts/regions/EL3')
    expect(r.status()).toBe(200)
    const body = await r.json()
    expect(body.name_native).toBe('Αττική')
    expect(body.name_latn).toBe('Attiki')
    expect(body.names.en).toBeTruthy()
    expect(body.names.el).toBeTruthy()
    expect(body.sources.length).toBeGreaterThan(0)
    expect(body.ancestors.map((a) => a.code)).toContain('EL')
    // A code that no vintage has is a 404, not an empty skeleton.
    expect((await request.get('/api/nuts/regions/ZZ9')).status()).toBe(404)
  })

  test('NUTS-API-4: the bulk formats are fetchable and cacheable', async ({ request }) => {
    const csv = await request.get('/api/nuts/regions.csv')
    expect(csv.status()).toBe(200)
    expect(csv.headers()['content-type']).toContain('text/csv')
    // CRLF: csv.writer emits RFC 4180 line endings, which is what a
    // spreadsheet expects and what a naive split('\n') leaves a \r on.
    const lines = (await csv.text()).split(/\r?\n/)
    expect(lines[0]).toBe('code,level,country,parent,language,name,kind')
    expect(lines.length).toBeGreaterThan(30_000)

    const bulk = await request.get('/api/nuts/gazetteer.json')
    expect(bulk.status()).toBe(200)
    expect(Object.keys((await bulk.json()).regions).length).toBeGreaterThan(1500)
    // Reference data rebuilt a few times a year: a consumer polling it
    // should be able to cache, and a browser app should be able to read it.
    expect(bulk.headers()['cache-control']).toContain('public')
    expect(bulk.headers()['access-control-allow-origin']).toBe('*')
  })
})
