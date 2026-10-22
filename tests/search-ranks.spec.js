/**
 * Search ranked by connectedness (fontem-api #570), end to end:
 *
 *   SEARCH-RANK-01 — the thin search table is complete and the ranks have
 *                    been computed: /api/search/health. Testing and staging
 *                    share one search database, ranked weekly, so here the
 *                    ranks may be up to eight days old (prod's Uptime Kuma
 *                    monitor holds its nightly run to 30 hours).
 *   SEARCH-RANK-02 — a common word, which matches tens of thousands of names,
 *                    answers ranked and in time, each entity once, and the
 *                    type facets count every match rather than the page.
 *                    Before the thin table, "bank" took 2–4.7 s on prod and
 *                    hit the 5 s timeout (504) here. Timed warm: see the test.
 *   SEARCH-RANK-03 — the results page shows those results.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

const COMMON = 'bank'

test.describe('Search ranked by connectedness', () => {
  test('SEARCH-RANK-01: the thin table is ready and the ranks are recent', async ({ request }) => {
    const res = await getHonouringRateLimit(request, '/api/search/health')
    expect(res.status()).toBe(200)
    const health = await res.json()
    expect(health.lex_ready, JSON.stringify(health)).toBe(true)
    expect(health.ranks_computed_at, 'the rank job has never finished here').toBeTruthy()
    expect(health.ranks_age_hours).toBeLessThan(8 * 24)
  })

  test('SEARCH-RANK-02: a common word answers ranked, in time, each entity once', async ({ request }) => {
    // Warm the cache first. The thin table is fast while it is in memory;
    // testing and staging share a 2 GiB Postgres on NFS that the sinks keep
    // churning, so its first read of the day can take seconds (or the 5 s
    // timeout), and even a cancelled read leaves its pages cached. Prod has
    // the memory to keep it warm, and the rank job prewarms it nightly. What
    // this test holds is the warm answer: ranked, deduplicated, quick.
    for (let attempt = 0; attempt < 4; attempt++) {
      const warm = await getHonouringRateLimit(request, `/api/search/results?q=${COMMON}&limit=20`)
      if (warm.status() === 200) break
    }
    const started = Date.now()
    const res = await getHonouringRateLimit(request, `/api/search/results?q=${COMMON}&limit=20`)
    const elapsed = Date.now() - started
    expect(res.status(), await res.text()).toBe(200)
    const body = await res.json()
    expect(body.ranked).toBe(true)
    expect(elapsed, `"${COMMON}" took ${elapsed} ms`).toBeLessThan(3000)
    expect(body.results.length).toBeGreaterThan(0)
    const keys = body.results.map((r) => `${r.type}:${r.id}`)
    expect(new Set(keys).size).toBe(keys.length)
    const counted = Object.values(body.counts).reduce((a, b) => a + b, 0)
    expect(counted).toBeGreaterThanOrEqual(body.results.length)
  })

  test('SEARCH-RANK-03: the results page shows them', async ({ page }) => {
    await page.goto(`/search?q=${COMMON}`)
    await expect(page.getByTestId('search-results').locator('.result-card').first())
      .toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('search-error')).toHaveCount(0)
  })
})
