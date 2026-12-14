/**
 * Search near the reader, and the kinds search finds since November 2026
 * (fontem-api #663 and #664, fontem-web #810), end to end:
 *
 *   SEARCH-NEAR-01 — /api/geo/client-region answers the reader's NUTS 3
 *                    region next to the country, and is uncacheable: a
 *                    cached estimate would be someone else's.
 *   SEARCH-NEAR-02 — /api/search/results takes the reader's region as
 *                    near= (a malformed one is a 422), and it moves that
 *                    region's results up without leaving anything out.
 *   SEARCH-NEAR-03 — legal acts are found, and Wikidata items where the
 *                    search lists them (etl-search-graph-index; testing and
 *                    staging share its rows, written weekly before the rank
 *                    job).
 *   SEARCH-NEAR-04 — the results page says which region it ranks by, lets
 *                    the reader pick another (sent as near=, remembered on
 *                    reload) and turn it off.
 *   SEARCH-NEAR-05 — the privacy policy explains it, where the page links.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

const searchRequest = (page, wanted) => page.waitForRequest(
  (r) => r.url().includes('/api/search/results?') && wanted(new URL(r.url()).searchParams),
  { timeout: 20_000 },
)

test.describe('Search near the reader', () => {
  test('SEARCH-NEAR-01: the region estimate has its fields and is never cached', async ({ request }) => {
    const res = await getHonouringRateLimit(request, '/api/geo/client-region?lang=en')
    expect(res.status()).toBe(200)
    expect(res.headers()['cache-control']).toContain('no-store')
    const body = await res.json()
    for (const key of ['country_alpha3', 'nuts0', 'nuts3', 'nuts3_name']) {
      expect(body, JSON.stringify(body)).toHaveProperty(key)
    }
    // The runner's address is usually inside the cluster, with no region;
    // where there is one it is a NUTS 3 code with a name.
    if (body.nuts3 !== null) {
      expect(body.nuts3).toMatch(/^[A-Z]{2}[A-Z0-9]{3}$/)
      expect(body.nuts3_name).toBeTruthy()
    }
  })

  test('SEARCH-NEAR-02: near= moves a region\'s results up and leaves nothing out', async ({ request }) => {
    const bad = await getHonouringRateLimit(request, '/api/search/results?q=hospital&near=lisbon')
    expect(bad.status()).toBe(422)

    // What this test holds is the ranking, not the time: a cold read of the
    // shared search database can take the 5 s statement timeout (a 504) and
    // the next one is quick (testing, 2026-11-20: 504 in 5.1 s, then 2.2 s,
    // then 0.1-0.2 s for every near). Warming once was not enough: promote
    // 29707 and attest 29717 each lost a first attempt to it, with the
    // shared index job writing into the same 2 GiB Postgres. SEARCH-RANK-02
    // holds the latency.
    // The top 20, not 50: promote 29762 still saw five 504s in a row at 50,
    // under the gate's own load; a bigger page reads far more of the cold big
    // table (testing: 2.1 s at 50 against 0.1 s at 20, the same second), and
    // SEARCH-RANK-02 asks for 20 too. On testing, 2026-11-20: Portuguese
    // results in the top 20 were 5 near PT and 0 near DE; German ones 3 near
    // DE and 0 near PT.
    const search = async (near) => {
      const url = `/api/search/results?q=hospital&limit=20${near ? `&near=${near}` : ''}`
      let res
      for (let attempt = 0; attempt < 5; attempt++) {
        res = await getHonouringRateLimit(request, url)
        if (res.status() !== 504) break
      }
      expect(res.status(), await res.text()).toBe(200)
      return res.json()
    }
    const plain = await search(null)
    const portugal = await search('PT')
    const germany = await search('DE')
    const share = (body, country) => body.results.filter((r) => r.country === country).length
    // Ranking, not filtering: the same matches are counted either way.
    expect(portugal.counts).toEqual(plain.counts)
    expect(share(portugal, 'PRT'), 'near=PT puts Portuguese results in the top 20')
      .toBeGreaterThan(share(germany, 'PRT'))
    expect(share(germany, 'DEU'), 'near=DE puts German results in the top 20')
      .toBeGreaterThan(share(portugal, 'DEU'))
  })

  test('SEARCH-NEAR-03: legal acts and Wikidata items are found', async ({ request }) => {
    // A cold read of the shared search database can take the 5 s timeout;
    // the next is quick (see SEARCH-NEAR-02).
    const found = async (query) => {
      let res
      for (let attempt = 0; attempt < 5; attempt++) {
        res = await getHonouringRateLimit(request, `/api/search/results?${query}&limit=5`)
        if (res.status() !== 504) break
      }
      expect(res.status(), await res.text()).toBe(200)
      return res.json()
    }
    const acts = await found('q=regulation&types=legislation')
    expect(acts.results.length, `no legal acts in mode ${acts.mode}`).toBeGreaterThan(0)
    for (const r of acts.results) {
      expect(r.type).toBe('legislation')
      expect(r.meta.eurlex_url).toMatch(/^https:\/\/eur-lex\.europa\.eu\//)
      expect(r.context).toMatch(/^CELEX /)
    }
    // Where the API asks the stores themselves (fontem-api #804) an item is a
    // way to find its entity, not a result of its own.
    if (acts.mode === 'stores') return
    // An item's card names what it describes: the page it opens.
    const items = await found('q=bank&types=wikidata')
    expect(items.results.length, 'no items: has etl-search-graph-index run here?').toBeGreaterThan(0)
    for (const r of items.results) {
      expect(r.type).toBe('wikidata')
      expect(r.id).toMatch(/^Q\d+$/)
      expect(Array.isArray(r.meta.links)).toBe(true)
    }
  })

  test('SEARCH-NEAR-04: the page names the region, takes another, and turns it off', async ({ page }) => {
    await page.goto('/search?q=hospital')
    const near = page.getByTestId('search-near')
    await expect(near).toBeVisible({ timeout: 15_000 })

    // With an estimate the reader changes it; without one (the usual case
    // for a runner inside the cluster) the page offers to pick one.
    const change = near.getByTestId('near-change')
    await (await change.isVisible() ? change : near.getByTestId('near-choose')).click()
    const picked = searchRequest(page, (p) => p.get('near') === 'PT')
    await page.getByTestId('near-picker').getByTestId('nuts-l0').selectOption('PT')
    await picked
    await expect(near.getByTestId('near-region')).toContainText('Portugal')
    // Not in the address: a shared link ranks for whoever opens it.
    expect(new URL(page.url()).searchParams.has('near')).toBe(false)

    // Remembered in this browser.
    const again = searchRequest(page, (p) => p.get('near') === 'PT')
    await page.reload()
    await again
    await expect(near.getByTestId('near-region')).toContainText('Portugal')

    // Turned off: searches go out without a region, also after a reload.
    const off = searchRequest(page, (p) => !p.has('near'))
    await near.getByTestId('near-off').click()
    await off
    await expect(near.getByTestId('near-estimate')).toBeVisible()
    const stillOff = searchRequest(page, (p) => !p.has('near'))
    await page.reload()
    await stillOff
    await expect(near.getByTestId('near-region')).toHaveCount(0)
  })

  test('SEARCH-NEAR-05: the privacy policy explains the estimate', async ({ page }) => {
    await page.goto('/search?q=hospital')
    const how = page.getByTestId('search-near').locator('a[href="/privacy#location"]')
    await expect(how).toBeVisible({ timeout: 15_000 })
    await how.click()
    await expect(page.locator('h2#location')).toBeVisible()
    await expect(page.locator('h2#location + p')).toContainText('IP address')
  })
})
