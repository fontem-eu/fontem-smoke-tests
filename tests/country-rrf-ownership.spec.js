/**
 * The country dashboards' Recovery Fund and Ownership sections (fontem-web
 * CountryRecoveryFund, CountryOwnershipTab; fontem-api
 * /countries/{code}/rrf-recipients and /countries/{code}/ownership), end to
 * end. Latvia is the case with both: its RRF top 100 and its business
 * register's company-to-company ownership (OpenSanctions lv_business_register)
 * are loaded in the shared graph testing and staging read.
 *
 *   RRF-01 — the API lists Latvia's largest RRF recipients, largest first,
 *            with the Scoreboard as a source.
 *   RRF-02 — the Taxes & budget tab shows them, each linked to its profile.
 *   RRF-03 — a non-member gets 404.
 *   OWN-01 — the API counts Latvia's company ownership from its register.
 *   OWN-02 — the Ownership tab opens on a member and on a non-member page.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

test.describe('Country Recovery Fund recipients and ownership', () => {
  test('RRF-01: the API lists Latvia\'s largest recipients', async ({ request }) => {
    const res = await getHonouringRateLimit(request, '/api/countries/LVA/rrf-recipients')
    expect(res.status(), await res.text()).toBe(200)
    const body = await res.json()
    // The Scoreboard lists the 100 largest per member state (95-110 rows
    // once a member's duplicates are folded, as the DQ check holds it).
    expect(body.recipients_count).toBeGreaterThanOrEqual(95)
    expect(body.recipients_count).toBeLessThanOrEqual(110)
    expect(body.total_eur).toBeGreaterThan(0)
    const amounts = body.recipients.map((r) => r.eur)
    expect(amounts).toEqual([...amounts].sort((a, b) => b - a))
    expect(body.sources.map((s) => s.url).join(' ')).toContain('recovery-and-resilience-scoreboard')
  })

  test('RRF-02: the Taxes & budget tab shows them, linked', async ({ page }) => {
    await page.goto('/country/LVA/finance')
    const section = page.getByTestId('country-rrf')
    await expect(section).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('rrf-kpi-total')).toBeVisible()
    const rows = page.getByTestId('rrf-recipients').locator('li')
    await expect(rows).toHaveCount(15)
    const href = await rows.first().locator('a').getAttribute('href')
    expect(href).toMatch(/^\/(company|authority)\/[\w-]+$/)
    await page.getByTestId('rrf-show-all').click()
    expect(await rows.count()).toBeGreaterThanOrEqual(95)
  })

  test('RRF-03: a non-member has no recipients', async ({ request }) => {
    const res = await getHonouringRateLimit(request, '/api/countries/NOR/rrf-recipients')
    expect(res.status()).toBe(404)
  })

  test('OWN-01: the API counts Latvia\'s company ownership', async ({ request }) => {
    const res = await getHonouringRateLimit(request, '/api/countries/LVA/ownership')
    expect(res.status(), await res.text()).toBe(200)
    const body = await res.json()
    expect(body.companies).toBeGreaterThan(0)
    expect(body.owned.register, 'no register ownership for Latvia').toBeGreaterThan(0)
    expect(body.owned.owned).toBeLessThanOrEqual(body.companies)
    expect(body.registers.map((r) => r.dataset)).toContain('lv_business_register')
    expect(body.groups.length).toBeGreaterThan(0)
    const owned = body.groups.map((g) => g.owned)
    expect(owned).toEqual([...owned].sort((a, b) => b - a))
  })

  test('OWN-02: the Ownership tab opens on any country\'s page', async ({ page }) => {
    await page.goto('/country/LVA')
    const tab = page.getByTestId('country-tab-ownership')
    await expect(tab).toBeVisible({ timeout: 15_000 })
    await tab.click()
    await expect(page).toHaveURL(/\/country\/LVA\/ownership$/)
    await expect(page.getByTestId('ownership-kpi-owned')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('ownership-groups').locator('li').first()).toBeVisible()
    await page.goto('/country/RUS')
    await expect(page.getByTestId('country-tab-ownership')).toBeVisible({ timeout: 15_000 })
  })
})
