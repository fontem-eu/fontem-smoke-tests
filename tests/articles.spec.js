/**
 * Two full UI-authored investigative articles, mirroring our real stories:
 *   1. Hungarian single-bidder procurement corruption
 *   2. Rape vs migration statistics (uses the correlation-matrix plot)
 *
 * The flow is driven THROUGH THE UI: build plots in the Data Studio (pick
 * source query -> combine -> choose chart incl. correlation matrix + bivariate
 * choropleth -> pocket), then create a data story, write the narrative, and
 * embed the pocketed plots. The API is used ONLY for test setup (auth + creating
 * the studio project's source queries, which are the data pipeline — typing
 * Cypher/SQL into CodeMirror char-by-char is inherently flaky).
 *
 * Doubles as rich authenticated traffic for the ZAP passive scan.
 */
import { test, expect, bootstrapToken } from './baseTest.js'

const RUN = String(Date.now())
// The Cypher side answers in ~1 s (measured); this budget is almost
// entirely the browser fetching and compiling a ~40MB DuckDB wasm on a
// shared CI node. 90s was flaky under cluster load with the old 250m-CPU
// runner; the runner now gets real CPU and this covers the long tail.
const COMBINE = 150_000

// The researcher's API token. Not the one auth.json was saved with: that is
// minted once at suite start and lives 15 minutes, while the gate runs for
// about 20, so whichever test reads it after the 15th minute gets a 401.
// bootstrapToken() hands out the same token and logs in again near expiry.

async function api(request, tok, method, path, data) {
  const opts = { headers: { Authorization: `Bearer ${tok}` } }
  if (data !== undefined) opts.data = data
  const r = await request[method.toLowerCase()](`/capi${path}`, opts)
  return { status: r.status(), body: await r.json().catch(() => null) }
}

// Create a studio project + its source queries via API (test setup).
async function seedProject(request, tok, name, queries) {
  const proj = await api(request, tok, 'POST', '/studio/projects', { name: `${name} ${RUN}` })
  expect(proj.status, JSON.stringify(proj.body)).toBe(201)
  const pid = proj.body.id
  for (const q of queries) {
    const r = await api(request, tok, 'POST', `/studio/projects/${pid}/queries`, q)
    expect(r.status).toBe(201)
  }
  return pid
}

// Build a plot in the studio UI from a seeded query, then pocket it.
// cfg(page) sets the chart-specific controls after the chart type is chosen.
async function buildPlot(page, pid, { queryName, chart, name, cfg }) {
  await page.goto(`/studio/p/${pid}/plot`)
  await expect(page.locator('[data-testid="studio-plot-view"]')).toBeVisible({ timeout: 30_000 })
  // pick the source query (label text carries the query name)
  await page.locator('[data-testid="plot-query-toggle"]', { hasText: queryName })
    .locator('input[type=checkbox]').check()
  // combine (transform auto-fills to SELECT * FROM q1)
  await page.click('[data-testid="plot-combine"]')
  // A query the Studio rejects shows plot-error and never a result: say
  // what it said now, rather than wait out COMBINE for a table that will
  // not come and report a timeout.
  const outcome = page.locator('[data-testid="plot-result"], [data-testid="plot-error"]')
  await expect(outcome.first()).toBeVisible({ timeout: COMBINE })
  const error = page.locator('[data-testid="plot-error"]')
  if (await error.isVisible()) throw new Error(`combine failed: ${await error.textContent()}`)
  // choose chart type + its controls
  await page.selectOption('[data-testid="plot-chart"]', chart)
  if (cfg) await cfg(page)
  await page.fill('[data-testid="plot-name"]', name)
  // pocket it for the story
  await page.click('[data-testid="plot-pocket"]')
  await expect(page.locator('[data-testid="plot-pocket"]')).toContainText('Pocketed', { timeout: 10_000 })
}

// Author a data story in the UI: title, abstract, narrative, embedded plots.
async function authorStory(page, { title, abstract, paras, plots }) {
  await page.goto('/my-stories')
  await page.click('[data-testid="create-btn"]')
  await page.click('[data-testid="new-story-btn"]')
  await page.waitForURL(/\/stories\/.*\/edit/, { timeout: 30_000 })
  const storyId = page.url().match(/\/stories\/([^/]+)\/edit/)?.[1]
  await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 15_000 })
  await page.fill('[data-testid="story-title-input"]', title)
  await page.fill('[data-testid="story-abstract-input"]', abstract)

  const body = page.locator('.tiptap-editor .tiptap')
  await body.click()
  for (const p of paras) { await body.pressSequentially(p, { delay: 1 }); await body.press('Enter') }

  // embed each pocketed plot from the widget picker
  for (const name of plots) {
    await page.click('[data-testid="tb-widget"]')
    await expect(page.locator('[data-testid="pocket-modal"]')).toBeVisible({ timeout: 10_000 })
    await page.locator('[data-testid="pocket-list"] .pocket-item', { hasText: name })
      .locator('.pocket-item-info').first().click()
    await expect(page.locator('[data-testid="pocket-modal"]')).toHaveCount(0, { timeout: 10_000 })
    await body.press('ArrowDown') // move off the freshly-inserted block
  }

  await page.click('[data-testid="save-story"]')
  await expect(page.locator('[data-testid="save-story"]')).toBeEnabled({ timeout: 10_000 })
  // reload → the embedded plots persisted + re-render live
  await page.goto(`/stories/${storyId}/edit`)
  await expect(page.locator('[data-testid="editor-body"]')).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('[data-testid="widget-viz"]')).toHaveCount(plots.length, { timeout: 30_000 })
  return storyId
}

// ── Cypher / SQL data pipelines (real Fontem data) ──
// Contracts are read from the graph. They used to come from Virtuoso over
// SPARQL, but the platform's own graphs left Virtuoso on 2026-10-26: it
// keeps the reference mirrors (EUR-Lex, EuroVoc, Wikidata) only.
// Authority.country is alpha-3, which is what the atlas map joins on.
// Bounded: Studio queries are cut off at 8 s, and these run against the
// shared graph. Over every contract (276k, through each authority) this took
// ~1 s warm but ran past the cap on a cold cache, so ARTICLE-1's first
// attempt failed with TransactionTimedOutClientConfiguration while its retry
// passed (promote 23660). One year off the publication_date index reads 34k
// contracts; the Hungarian list seeks Contract.country instead of scanning
// every Authority for one with country HUN.
const SB_RATE = `MATCH (c:Contract)
WHERE c.publication_date >= '2024-01-01' AND c.publication_date < '2025-01-01'
  AND c.is_single_bidder IS NOT NULL AND coalesce(c.is_current, true)
WITH c.country AS country, count(c) AS contracts,
     sum(CASE WHEN c.is_single_bidder THEN 1 ELSE 0 END) AS sb
WHERE contracts >= 20
RETURN country, contracts, round(sb * 1000.0 / contracts) / 10 AS single_pct
ORDER BY single_pct DESC`

const HU_SUPPLIERS = `MATCH (c:Contract {country: 'HUN'})-[:AWARDED_TO]->(co:Company)
WHERE c.value_eur IS NOT NULL AND coalesce(c.is_current, true)
RETURN co.name AS company, round(sum(c.value_eur) / 1000000) AS million_eur
ORDER BY million_eur DESC LIMIT 15`

const CRIME_MIGRATION = `SELECT c.geo_code AS country,
  MAX(c.value) FILTER (WHERE c.dimensions->>'iccs'='ICCS03011') AS rape,
  MAX(c.value) FILTER (WHERE c.dimensions->>'iccs'='ICCS0101') AS homicide,
  m.migration
FROM observation c
JOIN (SELECT geo_code, SUM(value) AS migration FROM observation WHERE dataset_code='migr_acq' AND time='2019-01-01T00:00:00+00:00' GROUP BY geo_code) m ON m.geo_code=c.geo_code
WHERE c.dataset_code='crim_off_cat' AND c.dimensions->>'unit'='P_HTHAB' AND c.time='2019-01-01T00:00:00+00:00'
GROUP BY c.geo_code, m.migration
HAVING MAX(c.value) FILTER (WHERE c.dimensions->>'iccs'='ICCS03011') IS NOT NULL
ORDER BY country`

test.describe('Investigative articles (UI-authored)', () => {
  test.describe.configure({ mode: 'serial' })
  test.setTimeout(360_000)

  test('ARTICLE-1: Hungarian single-bidder procurement corruption', async ({ page, request }) => {
    const tok = await bootstrapToken()
    // feature-detect the studio sharing model is deployed
    const probe = await api(request, tok, 'POST', '/studio/projects', { name: `probe ${RUN}` })
    test.skip(probe.status !== 201, 'studio not deployed here')

    const pid = await seedProject(request, tok, 'Hungary corruption', [
      { name: 'single-bidder by country', lang: 'cypher', query: SB_RATE },
      { name: 'Hungarian-state suppliers', lang: 'cypher', query: HU_SUPPLIERS },
    ])

    // Plot A — bar: single-bidder rate by country
    await buildPlot(page, pid, {
      queryName: 'single-bidder by country', chart: 'bar_h', name: `SB rate by country ${RUN}`,
      cfg: async (p) => {
        await p.selectOption('[data-testid="plot-x"]', 'country')
        await p.selectOption('[data-testid="plot-y"]', 'single_pct')
      },
    })
    // Plot B — bivariate choropleth: rate (colour) × contract volume (opacity)
    await buildPlot(page, pid, {
      queryName: 'single-bidder by country', chart: 'atlas_map', name: `SB bivariate map ${RUN}`,
      cfg: async (p) => {
        await p.selectOption('[data-testid="plot-geo"]', 'country')
        await p.selectOption('[data-testid="plot-value"]', 'single_pct')
        await p.selectOption('[data-testid="plot-bivariate"]', 'choropleth')
        await p.selectOption('[data-testid="plot-value2"]', 'contracts')
        await expect(p.locator('[data-testid="studio-map"]')).toBeVisible({ timeout: 20_000 })
      },
    })
    // Plot C — bar: top suppliers to the Hungarian state (€M)
    await buildPlot(page, pid, {
      queryName: 'Hungarian-state suppliers', chart: 'bar_h', name: `Top HU suppliers ${RUN}`,
      cfg: async (p) => {
        await p.selectOption('[data-testid="plot-x"]', 'company')
        await p.selectOption('[data-testid="plot-y"]', 'million_eur')
      },
    })

    await authorStory(page, {
      title: `Following the money: Hungary's single-bidder problem ${RUN}`,
      abstract: 'Across EU procurement, Hungary awards nearly half its public contracts with a single bidder — far above the EU norm. We map where the money goes.',
      paras: [
        'Single-bidder contracts — where only one company competes — are the clearest structural red flag in public procurement.',
        'Hungary sits near the top of the EU table, with the state directing large sums to a concentrated set of suppliers.',
      ],
      plots: [`SB rate by country ${RUN}`, `SB bivariate map ${RUN}`, `Top HU suppliers ${RUN}`],
    })
  })

  test('ARTICLE-2: Rape vs migration — a spurious correlation, examined', async ({ page, request }) => {
    const tok = await bootstrapToken()
    const probe = await api(request, tok, 'GET', '/studio/projects')
    test.skip(probe.status !== 200, 'studio not deployed here')

    const pid = await seedProject(request, tok, 'Rape vs migration', [
      { name: 'crime + migration by country', lang: 'sql', query: CRIME_MIGRATION },
    ])

    // Plot A — the correlation matrix (the headline analytical tool)
    await buildPlot(page, pid, {
      queryName: 'crime + migration by country', chart: 'corr_matrix', name: `Crime-migration correlation ${RUN}`,
      cfg: async (p) => {
        await expect(p.locator('[data-testid="corr-matrix"] rect.cm-cell').first()).toBeVisible({ timeout: 15_000 })
      },
    })
    // Plot B — bivariate choropleth: rape rate (colour) × migration (opacity)
    await buildPlot(page, pid, {
      queryName: 'crime + migration by country', chart: 'atlas_map', name: `Rape-migration map ${RUN}`,
      cfg: async (p) => {
        await p.selectOption('[data-testid="plot-geo"]', 'country')
        await p.selectOption('[data-testid="plot-value"]', 'rape')
        await p.selectOption('[data-testid="plot-bivariate"]', 'alpha')
        await p.selectOption('[data-testid="plot-value2"]', 'migration')
        await expect(p.locator('[data-testid="studio-map"]')).toBeVisible({ timeout: 20_000 })
      },
    })
    // Plot C — line: rape vs homicide rates across countries
    await buildPlot(page, pid, {
      queryName: 'crime + migration by country', chart: 'line', name: `Crime rates by country ${RUN}`,
      cfg: async (p) => {
        await p.selectOption('[data-testid="plot-x"]', 'country')
        // series checkboxes: rape + homicide
        const series = p.locator('[data-testid="plot-series"]')
        await series.locator('input[type=checkbox][value="rape"]').check()
        await series.locator('input[type=checkbox][value="homicide"]').check()
        await expect(p.locator('[data-testid="multi-line-chart"] path.mlc-line').first()).toBeVisible({ timeout: 15_000 })
      },
    })

    await authorStory(page, {
      title: `Rape and migration: what the correlation actually shows ${RUN}`,
      abstract: 'A correlation matrix across EU countries tests the claim that migration drives sexual violence. The data tells a more careful story.',
      paras: [
        'A correlation matrix lets us compare recorded rape rates, homicide rates and migration side by side across countries.',
        'Correlation is not causation: reporting rates, legal definitions and population structure all confound a naive reading.',
      ],
      plots: [`Crime-migration correlation ${RUN}`, `Rape-migration map ${RUN}`, `Crime rates by country ${RUN}`],
    })
  })
})
