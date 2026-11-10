/**
 * A member state's Taxes & budget tab (fontem-web CountryFinanceTab,
 * fontem-api /countries/{code}/public-finance), end to end:
 *
 *   FINANCE-01 — the API answers for France with the OECD's property and
 *                wealth taxes and the EU Tax Observatory's figures. Testing
 *                and staging read the shared stats store, which loads those
 *                sources (etl-oecd-tax-revenue, etl-tax-observatory) but
 *                only some of Eurostat's government datasets, so the budget
 *                parts may be null here; prod has them all.
 *   FINANCE-02 — the tab is offered on a member state's page, opens, and
 *                says whether France taxes individuals' net wealth.
 *   FINANCE-03 — a non-member's page has no such tab, and the API says 404.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

test.describe('Country taxes & budget', () => {
  test('FINANCE-01: the API answers for France', async ({ request }) => {
    const res = await getHonouringRateLimit(request, '/api/countries/FRA/public-finance')
    expect(res.status(), await res.text()).toBe(200)
    const body = await res.json()
    const taxes = body.wealth_taxes
    expect(taxes, 'no OECD tax revenue for France in the stats store').toBeTruthy()
    expect(taxes.categories.map((c) => c.category)).toContain('_T')
    const total = taxes.categories.find((c) => c.category === '_T')
    // France's tax revenue has been 40-50% of GDP for decades.
    expect(total.gdp).toBeGreaterThan(0.3)
    expect(total.gdp).toBeLessThan(0.6)
    expect(body.tax_havens?.offshore?.total_usd_bn, 'no EU Tax Observatory figures').toBeGreaterThan(0)
    expect(body.compare.length).toBeGreaterThan(0)
  })

  test('FINANCE-02: the tab opens on a member state and names its wealth tax', async ({ page }) => {
    await page.goto('/country/FRA')
    const tab = page.getByTestId('country-tab-finance')
    await expect(tab).toBeVisible({ timeout: 15_000 })
    await tab.click()
    await expect(page).toHaveURL(/\/country\/FRA\/finance$/)
    await expect(page.getByTestId('country-finance')).toBeVisible()
    await expect(page.getByTestId('finance-wealth-tax-note')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('finance-wealth-taxes').locator('tbody tr').first()).toBeVisible()
    await expect(page.getByTestId('finance-kpi-offshore')).toBeVisible()
  })

  test('FINANCE-03: a non-member has no tab and no figures', async ({ page, request }) => {
    const res = await getHonouringRateLimit(request, '/api/countries/USA/public-finance')
    expect(res.status()).toBe(404)
    await page.goto('/country/RUS')
    await expect(page.getByTestId('country-tab-imports')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('country-tab-finance')).toHaveCount(0)
  })
})
