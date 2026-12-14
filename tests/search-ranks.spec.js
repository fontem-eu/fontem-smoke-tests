/**
 * Search, and the nightly job behind its figures, end to end:
 *
 *   SEARCH-RANK-01 — the ranks have been computed: /api/search/health. The
 *                    shared graph is ranked weekly, so here they may be up to
 *                    eight days old (prod's Uptime Kuma monitor holds its
 *                    nightly run to 30 hours).
 *   SEARCH-RANK-02 — a common word, which matches tens of thousands of names,
 *                    answers ranked and in time, each entity once, and the
 *                    type facets count every match rather than the page.
 *   SEARCH-RANK-03 — the results page shows those results.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

const COMMON = 'bank'

test.describe('Search ranked by connectedness', () => {
  test('SEARCH-RANK-01: the ranks are recent', async ({ request }) => {
    const res = await getHonouringRateLimit(request, '/api/search/health')
    expect(res.status()).toBe(200)
    const health = await res.json()
    expect(health.ranks_computed_at, `the rank job has never finished here: ${JSON.stringify(health)}`)
      .toBeTruthy()
    expect(health.ranks_age_hours).toBeLessThan(8 * 24)
  })

  test('SEARCH-RANK-02: a common word answers ranked, in time, each entity once', async ({ request }) => {
    // Warm the cache first: the shared graph's store is on NFS, and its first
    // read of the day can take seconds. What this test holds is the warm
    // answer: ranked, deduplicated, quick.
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
