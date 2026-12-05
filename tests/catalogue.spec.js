/**
 * The source catalogue (owner's decision of 2026-12-05), end to end:
 * load_source_catalogue (fontem-api#752) puts every dataset and data source
 * into the graph, /catalogue/sources serves it, and the Catalogue page in
 * the rail lays it out.
 *
 *   CATALOGUE-01 — the API lists the worldwide/EU sources and each kind of
 *                  national source with its instances; Latvia's company
 *                  register is loaded (shared runs its slice).
 *   CATALOGUE-02 — the page shows the legend, the national part with every
 *                  member state, and narrows it to one country.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

test.describe('Source catalogue', () => {
  test('CATALOGUE-01: the API lists sources and each country\'s instance', async ({ request }) => {
    const res = await getHonouringRateLimit(request, '/api/catalogue/sources')
    expect(res.status(), await res.text()).toBe(200)
    const body = await res.json()
    expect(body.member_states).toHaveLength(27)
    expect(body.sources.length).toBeGreaterThan(10)
    expect(body.sources.map((s) => s.source_id)).toContain('eu-ted')
    const registers = body.categories.find((c) => c.category_id === 'company_register')
    expect(registers, 'no company-register category').toBeTruthy()
    const lv = registers.instances.find((i) => i.country === 'LVA')
    expect(lv?.status).toBe('loaded')
    expect(lv?.last_loaded_at).toBeTruthy()
    // The private tracker reference never leaves the API.
    expect(JSON.stringify(body)).not.toContain('fontem/gitops#')
  })

  test('CATALOGUE-02: the page lays out the catalogue and filters by country', async ({ page }) => {
    await page.goto('/catalogue')
    await expect(page.getByTestId('catalogue-legend')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('catalogue-company_register-LVA')).toContainText(/Loaded/)
    await expect(page.getByTestId('catalogue-company_register-DEU')).toBeVisible()
    await page.getByTestId('catalogue-country').selectOption('FRA')
    await expect(page.getByTestId('catalogue-company_register-DEU')).toHaveCount(0)
    await expect(page.getByTestId('catalogue-company_register-FRA')).toBeVisible()
    await expect(page.getByTestId('nav-catalogue')).toHaveAttribute('href', '/catalogue')
  })
})
