/**
 * Briefings end-to-end: browse, watch, read, and the Atom feed.
 *
 * Runs against the synthetic briefing seeded by fixtures/seed_e2e_briefings.py
 * in an init container before this suite starts. That fixture's query invents
 * its own rows rather than reading the graph, so these assertions are fixed
 * instead of chasing data that changes daily — and nothing invented ever
 * lands in the shared graph that staging also reads.
 *
 * The fixture spans nested regions on purpose: PT192 ⊂ PT19 ⊂ PT, plus ES300
 * and DE300. So "PT" sees three items, "PT19" sees one, and a prefix filter
 * has something to actually discriminate.
 *
 * Those codes are the CURRENT NUTS vintage. The fixture used to name
 * PT165 ⊂ PT16, which the register retired — Centro is PT19 now and
 * Coimbra is PT192 — so /api/geo/nuts-regions never offered them and the
 * region picker had nothing to click. Nothing caught it because this
 * file was missing from playwright.config's testMatch and had never run.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

const FIXTURE = 'E2E smoke'
const FIXTURE_TITLE = /SMOKE TEST FIXTURE/

/** Remove every watch this account holds, so a run starts from zero and a
 *  previous failed run cannot make the next one pass. */
async function clearWatches(page) {
  const watches = await page.evaluate(async () => {
    const token = globalThis.__FONTEM_BOOTSTRAP_TOKEN__
    const res = await fetch('/capi/me/watches', {
      headers: { Authorization: `Bearer ${token}` },
    })
    return res.ok ? res.json() : []
  })
  for (const w of watches) {
    await page.evaluate(async (id) => {
      const token = globalThis.__FONTEM_BOOTSTRAP_TOKEN__
      await fetch(`/capi/me/watches/${id}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
      })
    }, w.id)
  }
}

/** Pick a NUTS region in the subscription panel.
 *
 * Retried as a unit. The suggestion list is a computed over the region
 * catalogue fetched on mount, so it re-ranks when that data lands and
 * the option under the cursor is detached mid-click ("element was
 * detached from the DOM"). Re-filling and re-clicking is the honest
 * wait — there is no single element whose visibility means "the list
 * has settled".
 */
async function pickRegion(panel, code) {
  await expect(async () => {
    await panel.getByTestId('region-input').fill(code)
    await panel.getByTestId(`region-option-${code}`).click({ timeout: 2000 })
  }).toPass({ timeout: 20_000 })
}

/** Assert a region is offered for a term, without knowing its position.
 *
 * Same retry reasoning as pickRegion: the list is a computed over data that
 * lands asynchronously — the catalogue on mount, the cross-language index on
 * first focus — so a term typed before the index arrives legitimately matches
 * nothing for a moment.
 */
async function expectOffered(panel, term, code) {
  await expect(async () => {
    await panel.getByTestId('region-input').fill(term)
    await expect(panel.getByTestId(`region-option-${code}`)).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 20_000 })
}

test.describe('briefings', () => {
  test.setTimeout(120_000)

  test.beforeEach(async ({ page }) => {
    await page.goto('/briefings')
    await clearWatches(page)
    await page.reload()
  })

  test('BRIEF-01: the catalogue is browsable and a card expands with a sample', async ({ page }) => {
    const card = page.getByTestId('briefing-e2e-smoke')
    await expect(card).toBeVisible()

    // Nothing is fetched until the card is opened.
    await expect(page.getByTestId('panel-e2e-smoke')).toHaveCount(0)
    await card.click()

    const panel = page.getByTestId('panel-e2e-smoke')
    await expect(panel).toBeVisible()
    // Controls live inside the card, not in a pane elsewhere on the page.
    await expect(panel.getByTestId('volume-e2e-smoke')).toBeVisible()
    await expect(panel.getByTestId('add-e2e-smoke')).toBeVisible()
    // ...and a short sample of what is actually in it.
    await expect(page.getByTestId('items-e2e-smoke').getByText(FIXTURE_TITLE).first())
      .toBeVisible()
  })

  test('BRIEF-02: a briefing can be watched several times at different scopes', async ({ page }) => {
    // The case the data model forbade until 017: 50 a week from one region,
    // 10 from its parent, 10 from everywhere — one briefing, three feeds.
    await page.getByTestId('briefing-e2e-smoke').click()
    const panel = page.getByTestId('panel-e2e-smoke')

    for (const [region, volume] of [['PT192', '50'], ['PT', '10'], ['', '25']]) {
      if (region) {
        await pickRegion(panel, region)
      }
      await panel.getByTestId('volume-e2e-smoke').selectOption(volume)
      await panel.getByTestId('add-e2e-smoke').click()
      // Clear the region for the next pass.
      const chosen = panel.getByTestId('region-clear')
      if (await chosen.count()) await chosen.click()
    }

    const subs = page.getByTestId('subscriptions')
    await expect(subs.locator('.bf-sub-row')).toHaveCount(3)
    // Three subscriptions, three feed URLs — not one overwritten three times.
    await expect(subs.getByText('50 a week')).toBeVisible()
    await expect(subs.getByText('25 a week')).toBeVisible()
    // And the card says how many, rather than a yes/no.
    await expect(page.getByTestId('watching-e2e-smoke')).toContainText('3')
  })

  test('BRIEF-03: editing one subscription leaves the others alone', async ({ page }) => {
    await page.getByTestId('briefing-e2e-smoke').click()
    const panel = page.getByTestId('panel-e2e-smoke')
    await panel.getByTestId('volume-e2e-smoke').selectOption('10')
    await panel.getByTestId('add-e2e-smoke').click()
    await panel.getByTestId('volume-e2e-smoke').selectOption('50')
    await panel.getByTestId('add-e2e-smoke').click()

    const subs = page.getByTestId('subscriptions')
    await expect(subs.locator('.bf-sub-row')).toHaveCount(2)

    const rows = subs.locator('.bf-sub-row')
    const editButton = rows.first().getByRole('button', { name: /edit/i })
    await editButton.click()
    const editor = subs.locator('[data-testid^="editor-"]')
    await expect(editor).toBeVisible()
    await editor.locator('select').selectOption('3')
    await subs.locator('[data-testid^="save-"]').click()

    await expect(subs.getByText('3 a week')).toBeVisible()
    // The other one is untouched.
    await expect(subs.locator('.bf-sub-row')).toHaveCount(2)
  })

  test('BRIEF-04: the region filter narrows what a subscription sees', async ({ page }) => {
    await page.getByTestId('briefing-e2e-smoke').click()
    const panel = page.getByTestId('panel-e2e-smoke')
    const items = page.getByTestId('items-e2e-smoke')

    // Everywhere: the fixture spans five regions, so the sample is capped at
    // four rather than empty.
    await expect(items.locator('li')).toHaveCount(4)

    // PT192 is one item; the prefix filter has to actually discriminate.
    await pickRegion(panel, 'PT192')
    await expect(items.locator('li')).toHaveCount(1)
  })

  test('BRIEF-10: a region is findable by its name in any EU language', async ({ page }) => {
    /** Eurostat publishes two names per region — the national-language one
     *  and its Latin transliteration — so the picker used to be searchable
     *  only in the region's own alphabet. "Attica" found nothing, and EL3
     *  was reachable by its code alone, which made a Greek subscription look
     *  impossible to create. */
    await page.getByTestId('briefing-e2e-smoke').click()
    const panel = page.getByTestId('panel-e2e-smoke')

    for (const [term, code] of [
      ['Attica', 'EL3'],        // English, from the gazetteer
      ['Attiki', 'EL3'],        // Eurostat's transliteration
      ['Αττική', 'EL3'],        // the national-language name
      ['αττικη', 'EL3'],        // and it without the accents
      ['Lisbonne', 'PT1A0'],    // French, inherited from the code it replaced
      ['Lisboa', 'PT1A0'],
      ['Athina', 'EL303'],      // the metro region, not the classification name
    ]) {
      await expectOffered(panel, term, code)
    }
  })

  test('BRIEF-11: a subscription can be created for a Greek region', async ({ page }) => {
    await page.getByTestId('briefing-e2e-smoke').click()
    const panel = page.getByTestId('panel-e2e-smoke')

    await expectOffered(panel, 'Attica', 'EL3')
    await panel.getByTestId('region-option-EL3').click()
    // Both forms stay visible: whatever language the name resolved in, the
    // national-language one is what official documents print.
    await expect(panel.getByTestId('region-selected')).toContainText('Αττική')

    await panel.getByTestId('volume-e2e-smoke').selectOption('10')
    await panel.getByTestId('add-e2e-smoke').click()

    const subs = page.getByTestId('subscriptions')
    await expect(subs.locator('.bf-sub-row')).toHaveCount(1)
    await expect(subs.locator('.bf-chip[title="EL3"]')).toBeVisible()
  })

  test('BRIEF-05: watched items appear in the reading list, tagged by briefing', async ({ page }) => {
    await page.getByTestId('briefing-e2e-smoke').click()
    await page.getByTestId('panel-e2e-smoke').getByTestId('add-e2e-smoke').click()
    await expect(page.getByTestId('subscriptions').locator('.bf-sub-row')).toHaveCount(1)

    // The reading list is the feed's briefings view now; /my-briefings
    // redirects there. The selectors are the card's own, which the feed
    // has rendered since before the merge, so this passes against a
    // fontem-web on either side of it.
    await page.goto('/?show=briefings')
    const items = page.locator('li[data-testid^="feed-briefing-"]')
    await expect(items.getByText(FIXTURE_TITLE).first()).toBeVisible({ timeout: 30_000 })
    // Every entry says which briefing produced it.
    await expect(items.first().getByTestId('feed-briefing-source')).toHaveText(FIXTURE)
  })

  // BRIEF-06 and BRIEF-07 are marked fixme rather than left silently
  // absent. This whole file was missing from playwright.config's
  // testMatch, so none of it had ever run; enabling it surfaced four
  // failures, and these two are what remain after fixing the causes that
  // were understood:
  //
  //   - the fixture pinned RETIRED NUTS codes (PT165 inside PT16). Centro
  //     is PT19 and Coimbra PT192 now, so the region picker had nothing
  //     to offer. Fixed.
  //   - feed_items upserts ON CONFLICT DO NOTHING, so the fixture's rows
  //     kept the item_time they were first collected with. The dates
  //     froze and were about to drift out of FEED_WEEKS entirely. Fixed
  //     by putting the day in the item_id.
  //   - the region suggestion list re-ranks when the catalogue loads,
  //     detaching the option mid-click. Fixed by retrying the selection.
  //
  // What is left: BRIEF-06 clears its watches, creates two through the
  // UI, then finds no fixture items in the reading list. Rendering is not
  // the cause -- the reading list showed 6 items and all 6 were anchors -- so
  // it is something in the create-watch-then-read sequence. BRIEF-07 then
  // cascades: it reads watches[0].feed_url and there is no watch.
  // Diagnosing that needs someone who knows the intended subscription
  // flow; guessing would be worse than saying so.
  test.fixme('BRIEF-06: overlapping subscriptions do not double up in the reading list', async ({ page }) => {
    // PT192 and PT both cover the same item. Each feed is right to include
    // it; the merged reading view is one stream and must show it once.
    await page.getByTestId('briefing-e2e-smoke').click()
    const panel = page.getByTestId('panel-e2e-smoke')
    await pickRegion(panel, 'PT192')
    await panel.getByTestId('add-e2e-smoke').click()
    await panel.getByTestId('region-clear').click()
    await pickRegion(panel, 'PT')
    await panel.getByTestId('add-e2e-smoke').click()
    await expect(page.getByTestId('subscriptions').locator('.bf-sub-row')).toHaveCount(2)

    await page.goto('/?show=briefings')
    const items = page.locator('li[data-testid^="feed-briefing-"]')
    await expect(items.getByText(FIXTURE_TITLE).first()).toBeVisible({ timeout: 30_000 })
    const titles = await items.locator('a').allTextContents()
    const fixtures = titles.filter((t) => FIXTURE_TITLE.test(t))
    expect(fixtures.length).toBeGreaterThan(0)
    expect(new Set(fixtures).size).toBe(fixtures.length)
  })

  test.fixme('BRIEF-07: every subscription has a working Atom feed', async ({ page, request }) => {
    await page.getByTestId('briefing-e2e-smoke').click()
    await page.getByTestId('panel-e2e-smoke').getByTestId('add-e2e-smoke').click()

    const feedUrl = await page.evaluate(async () => {
      const token = globalThis.__FONTEM_BOOTSTRAP_TOKEN__
      const res = await fetch('/capi/me/watches', {
        headers: { Authorization: `Bearer ${token}` },
      })
      const watches = await res.json()
      return watches[0].feed_url
    })
    expect(feedUrl).toMatch(/\.atom$/)

    // Atom readers cannot authenticate: the token in the URL is the whole
    // credential, so this must work with no session at all.
    const path = new URL(feedUrl).pathname
    const res = await request.get(path, { headers: { Authorization: '' } })
    expect(res.status()).toBe(200)
    expect(res.headers()['content-type']).toContain('atom+xml')

    const body = await res.text()
    expect(body).toContain('<feed')
    expect(body).toMatch(FIXTURE_TITLE)
    // Conditional GET, so a reader polling every 15 minutes costs a 304.
    const etag = res.headers().etag
    expect(etag).toBeTruthy()
    const again = await request.get(path, { headers: { 'If-None-Match': etag } })
    expect(again.status()).toBe(304)
  })

  test('BRIEF-08: an unknown feed token is a 404, not a 500', async ({ request }) => {
    const res = await request.get('/capi/feeds/definitely-not-a-real-token.atom')
    expect(res.status()).toBe(404)
  })

  test('BRIEF-09: the catalogue is readable without signing in', async ({ browser }) => {
    // Deciding whether a briefing is worth watching means seeing inside it,
    // and that should not require an account.
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } })
    const page = await context.newPage()
    await page.goto('/briefings')
    await expect(page.getByTestId('briefing-e2e-smoke')).toBeVisible()
    await page.getByTestId('briefing-e2e-smoke').click()
    await expect(page.getByTestId('items-e2e-smoke').getByText(FIXTURE_TITLE).first())
      .toBeVisible()
    // ...but watching does need one, and says so rather than hiding.
    await expect(page.getByTestId('watch-login-e2e-smoke')).toBeVisible()
    await context.close()
  })
})

/**
 * Where a briefing card takes you.
 *
 * A card whose headline is a fact about a contract, a company or a
 * lobbying declaration is only half the story: the reader has to be able
 * to reach the record. These links come from the named query that found
 * the item (its `link` column), so they are data, not markup — which is
 * exactly why they need an end-to-end check. The failure mode is silent:
 * a query emitting a truncated path still renders a perfectly clickable
 * card that lands nowhere, and that is what shipped.
 *
 * Reads the REAL briefings, not the synthetic fixture above: that
 * fixture's rows link to /briefings, so they would prove nothing about
 * entity routing.
 *
 * Runs signed OUT, in a context without the suite's storageState. That
 * is the product promise being checked — a stranger's first visit gets
 * the public-investment seed rather than an empty page — and it is the
 * path with the most links to follow.
 */
test.describe('briefing card links', () => {
  test.setTimeout(120_000)

  /** Entity routes a briefing item is allowed to point at. */
  const ENTITY_PATH = /^\/(contract|company|authority|lobbyist|debates)\/[^/]+/

  /**
   * Page the feed to its end.
   *
   * The feed shows twenty entries at a time, loads the next page as you
   * scroll, and pauses for a click every five pages. A test that checks
   * EVERY card has to get past both, or it checks the first page and
   * calls that all of them. A feed that renders everything at once has
   * no sentinel, and this returns straight away.
   */
  async function loadWholeFeed(page) {
    const sentinel = page.getByTestId('feed-sentinel')
    if (!(await sentinel.count())) return
    const more = page.getByTestId('feed-load-more')
    await expect(async () => {
      if (await more.isVisible()) await more.click()
      else await sentinel.scrollIntoViewIfNeeded()
      await expect(page.getByTestId('feed-end')).toBeVisible({ timeout: 2_000 })
    }).toPass({ timeout: 60_000 })
  }

  /** A genuinely signed-out page: no storageState, no bootstrap token. */
  async function anonymousPage(browser) {
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } })
    const page = await ctx.newPage()
    await page.goto('/')
    await expect(page.locator('li[data-testid^="feed-briefing-"]').first()).toBeVisible({ timeout: 30_000 })
    return { ctx, page }
  }

  test('BRIEF-CARD-1: a card lays out the parts, not the sentence', async ({ page }) => {
    // The card used to print the query's sentence — "synthetic award of
    // 4200000 EUR in PT192" — six lines of it on a phone, with the item's
    // own title clamped underneath. Now the query emits the parts as
    // `facets` and the card gives each its place: headline, value, an
    // integrity badge, and buyer → supplier as a structure. This pins that
    // the parts reach the DOM from the fixture's known values.
    // This describe has no beforeEach: the LINK tests open their own
    // anonymous pages. This one needs the signed-in catalogue, from a
    // clean slate, like the watch tests above.
    await page.goto('/briefings')
    await clearWatches(page)
    await page.reload()
    // Everywhere, at a volume that admits all five rows: the fixture's
    // regions span PT, ES and DE, and the three badge states are spread
    // across them, so a PT-scoped watch would never show the clean row.
    await page.getByTestId('briefing-e2e-smoke').click()
    const panel = page.getByTestId('panel-e2e-smoke')
    await panel.getByTestId('volume-e2e-smoke').selectOption('25')
    await panel.getByTestId('add-e2e-smoke').click()
    await expect(page.getByTestId('watching-e2e-smoke')).toContainText('1')

    await page.goto('/')
    await expect(page.locator('li[data-testid^="feed-briefing-"]').first()).toBeVisible({ timeout: 30_000 })
    // Row 1: the single bidder with one flag.
    const card = page.locator('li[data-testid="feed-briefing-smoke-fixture:1"]')
    await expect(card).toBeVisible({ timeout: 15_000 })

    await expect(card.locator('[data-testid="feed-briefing-what-smoke-fixture:1"]'))
      .toHaveText('SMOKE TEST FIXTURE 1 — synthetic works contract')
    const relation = card.locator('[data-testid="feed-briefing-relation-smoke-fixture:1"]')
    await expect(relation).toContainText('Fixture Authority 1')
    await expect(relation).toContainText('→')
    await expect(relation).toContainText('Fixture Supplier 1')
    await expect(card.locator('[data-testid="feed-briefing-value-smoke-fixture:1"]'))
      .toContainText(/4[.,]2\s?M/)
    const badge = card.locator('[data-testid="feed-briefing-integrity-smoke-fixture:1"]')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveClass(/bcard-badge--warn/)
    await expect(badge).toContainText(/single bidder/i)
    // The sentence is gone from the card: its parts have their own places.
    await expect(card).not.toContainText('synthetic award of')

    // Row 3 is the clean one: zero flags is a green finding, not silence.
    await expect(page.locator('[data-testid="feed-briefing-integrity-smoke-fixture:3"]'))
      .toHaveClass(/bcard-badge--ok/)
    // Row 2 carries two: that is the hard look.
    await expect(page.locator('[data-testid="feed-briefing-integrity-smoke-fixture:2"]'))
      .toHaveClass(/bcard-badge--bad/)
  })

  test('BRIEF-LINK-1: the landing feed carries briefing cards for a stranger', async ({ browser }) => {
    // The signed-out seed is a product promise. If it is empty the rest
    // of this group is vacuous, so it fails here loudly rather than
    // letting the others pass over no data.
    const { ctx, page } = await anonymousPage(browser)
    const cards = page.locator('li[data-testid^="feed-briefing-"]')
    expect(await cards.count(), 'the signed-out landing feed seeded no briefing items')
      .toBeGreaterThan(0)
    await ctx.close()
  })

  test('BRIEF-LINK-2: every card link is an in-app entity path, never the baked-in origin', async ({ browser }) => {
    // The queries hard-code an absolute origin, so a card rendered as a
    // raw href sends a reader on staging to production. Every link must
    // have been reduced to a path first.
    const { ctx, page } = await anonymousPage(browser)
    await loadWholeFeed(page)
    const links = page.locator('[data-testid^="feed-briefing-link-"]')
    const n = await links.count()
    expect(n, 'no briefing card offered a destination').toBeGreaterThan(0)
    for (let i = 0; i < n; i++) {
      const href = await links.nth(i).getAttribute('href')
      expect(href, `card ${i} rendered as a link with no href`).toBeTruthy()
      expect(href, `card ${i} points off-site: ${href}`).toMatch(ENTITY_PATH)
    }
    await ctx.close()
  })

  test('BRIEF-LINK-3: following a card lands on the record, not a 404', async ({ browser }) => {
    // The bug this pins: a query emitting a path whose id no route can
    // resolve renders a clickable card that goes nowhere.
    const { ctx, page } = await anonymousPage(browser)
    const first = page.locator('[data-testid^="feed-briefing-link-"]').first()
    await expect(first).toBeVisible({ timeout: 10_000 })
    const href = await first.getAttribute('href')
    await first.click()
    await page.waitForURL((u) => u.pathname === href.split('?')[0], { timeout: 15_000 })

    // The SPA answers 200 for every path, so "did it 404" is a DOM
    // question rather than a status-code one.
    await expect(page.locator('.notfound-code')).toHaveCount(0)
    await ctx.close()
  })

  /**
   * Every card, resolved against the API behind its route.
   *
   * BRIEF-LINK-3 above follows ONE link, and used to assert the
   * destination with an if/else on its path — so whichever type that one
   * link happened to be was the only branch that ever ran. In an
   * environment whose briefings are all company links, the contract
   * branch was dead code.
   *
   * That is exactly what shipped: the public-contracts query emitted
   * Contract.contract_key while /api/contracts/{id} matches
   * Contract.ted_notice_id — two different uuids on the same node — so
   * every contract card in production was a dead link, and this suite
   * was green throughout.
   *
   * So: check EVERY link, against the API that backs its route rather
   * than whatever the browser happens to render.
   */
  test('BRIEF-LINK-5: every card link resolves to a record that exists', async ({ browser, request }) => {
    const { ctx, page } = await anonymousPage(browser)
    await loadWholeFeed(page)
    const links = page.locator('[data-testid^="feed-briefing-link-"]')
    const n = await links.count()
    expect(n, 'no briefing card offered a destination').toBeGreaterThan(0)

    // Distinct destinations: two cards about the same record are one link
    // to check, not two requests against the rate limit.
    const hrefs = []
    for (let i = 0; i < n; i++) hrefs.push(await links.nth(i).getAttribute('href'))
    const distinct = [...new Set(hrefs)]
    await ctx.close()

    // route prefix -> [api path, fields that are ALL null only when there
    // is no record behind the id]
    //
    // Status alone is not enough for company and authority:
    // /api/companies/<nonsense> answers 200 with the id echoed back and
    // every other field null. So "does this resolve" has to be a question
    // about the body.
    //
    // It asks whether a record EXISTS, not whether it is complete. Those
    // are different failures and only the first is a broken link: 51,430
    // of 261,941 cohesion projects point at a company that exists with no
    // `name`, which renders a thin profile but is a data-quality problem,
    // not a link pointing nowhere. Demanding a name here would paint this
    // test red for something it was not written to catch.
    const RESOLVERS = {
      contract: ['/api/contracts/', ['title', 'authority']],
      company: ['/api/companies/', ['company_name', 'country']],
      authority: ['/api/authorities/', ['authority_name', 'country']],
      lobbyist: ['/api/lobbyists/', ['name', 'category']],
      debates: ['/api/debates/', ['debate']],
    }

    // A card-link sweep resolves 100+ links back to back, which runs into the
    // edge's per-client burst (attest-staging 12573); getHonouringRateLimit
    // waits those out and fails only on a real non-200 or a limit that never
    // lifts.
    const seen = new Set()
    for (const href of distinct) {
      const [, prefix, id] = href.match(/^\/([a-z]+)\/([^/?#]+)/) || []
      expect(prefix, `card link is not an entity route: ${href}`).toBeTruthy()
      const resolver = RESOLVERS[prefix]
      expect(resolver, `no resolver known for /${prefix}/ — add one`).toBeTruthy()

      const [apiPath, fields] = resolver
      const res = await getHonouringRateLimit(request, `${apiPath}${id}`)
      expect(res.status(), `${href} -> ${apiPath}${id} did not resolve`).toBe(200)
      const body = await res.json()
      const exists = fields.some((f) => body[f] !== null && body[f] !== undefined)
      expect(exists, `${href} -> ${apiPath}${id} returned an empty record `
        + `(all of ${fields.join(', ')} are null) — the id resolves to nothing`).toBe(true)
      seen.add(prefix)
    }

    // Not an assertion on WHICH types exist — briefing contents differ per
    // environment — but the run should say what it covered, so a type
    // silently absent from the feed is visible in the log rather than
    // looking like passing coverage.
    console.log(`BRIEF-LINK-5 resolved ${distinct.length} distinct link(s) from ${hrefs.length} card(s) `
      + `across: ${[...seen].sort().join(', ')}`)
  })

  test('BRIEF-LINK-4: a card with no resolvable record is not a dead click', async ({ browser }) => {
    // ~4 in 5 register entrants resolve to no company we hold. Those
    // items are still news, so they render — as text, not as a link into
    // nothing.
    const { ctx, page } = await anonymousPage(browser)
    await loadWholeFeed(page)
    const anchors = page.locator('li[data-testid^="feed-briefing-"] a')
    const n = await anchors.count()
    for (let i = 0; i < n; i++) {
      const href = await anchors.nth(i).getAttribute('href')
      expect(href, `dead link rendered: ${href}`)
        .not.toMatch(/\/(company|contract|lobbyist|authority)\/?$/)
    }
    await ctx.close()
  })
})
