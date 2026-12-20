/**
 * A public body that is also a company reads as the whole ensemble
 * (fontem/gitops#765, fontem-api#689, fontem-web#839):
 *   TWIN-01 — /api/authorities/{id} carries the company side, and its wins
 *             agree with the company endpoint: each contract counted once
 *             across the body's company records.
 *   TWIN-02 — the company page redirects to the authority page, which says
 *             near the top that the body is mainly a supplier and lists
 *             what it won before what it bought.
 *   TWIN-03 — the authority's Contracts tab lists both sides.
 *
 * The body is fixed on purpose: SWIETELSKY Rail CZ s.r.o. is one TED
 * authority and two company records (one misspelt, "Swieteslky") that the
 * consolidator asserted SAME_AS on the shared graph. It won 17 contracts
 * and bought 1, and one contract is awarded to both records. If the pair
 * stops resolving, the consolidator is what changed, not this page.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

const AUTHORITY = 'e558905d-b7f0-5a65-8d1c-2c155297c0d6'
const COMPANY = 'b868d259-3e5f-5018-aa1e-81b55becf168'

test.describe('Authority that is also a company', () => {
  test('TWIN-01: the authority carries its company side, each contract once', async ({ request }) => {
    const res = await getHonouringRateLimit(request, `/api/authorities/${AUTHORITY}`)
    expect(res.status()).toBe(200)
    const authority = await res.json()
    const side = authority.as_company
    expect(side, 'the authority should carry its company side').toBeTruthy()
    expect(side.companies.map((c) => c.gmr_id)).toContain(COMPANY)
    expect(side.contract_count).toBeGreaterThan(authority.contract_count)
    expect(side.total_contract_value_eur).toBeGreaterThan(0)

    // The company endpoint reads the same identity class: the same wins,
    // not the sum over the records (which counts the shared contract twice).
    const won = await getHonouringRateLimit(request, `/api/companies/${side.gmr_id}/contracts?limit=1`)
    expect(won.status()).toBe(200)
    const company = await won.json()
    expect(company.contract_count).toBe(side.contract_count)
    expect(company.total_contract_value_eur).toBeCloseTo(side.total_contract_value_eur, 0)
  })

  test('TWIN-02: the company page opens on the authority, wins first', async ({ page }) => {
    await page.goto(`/company/${COMPANY}/profile`)
    // One page per entity (fontem-web, 2026-12-20): the old tab URL lands on
    // the authority's page, at its top. The tabbed shell kept /profile.
    await expect(page).toHaveURL(new RegExp(`/authority/${AUTHORITY}(/profile)?$`), { timeout: 20_000 })

    const banner = page.getByTestId('twin-supplier-banner')
    await expect(banner).toBeVisible({ timeout: 20_000 })
    await expect(banner).toContainText('Mainly a supplier')
    await expect(page.getByTestId('twin-won-count')).toHaveText(/^\d+ contracts won, €/)
    await expect(page.getByTestId('twin-records')).toContainText('SWIETELSKY Rail CZ')

    // What it won, before what it bought, with rows in it.
    const won = page.getByTestId('twin-contracts-won')
    await expect(won.getByRole('heading', { name: 'Contracts won as a supplier' })).toBeVisible()
    await expect(won.locator('[data-testid^="contract-row-"]').first()).toBeVisible({ timeout: 20_000 })
    const order = await page.locator('[data-testid^="twin-contracts-"]').evaluateAll(
      (els) => els.map((el) => el.dataset.testid).filter((id) => id !== 'twin-contracts'))
    expect(order).toEqual(['twin-contracts-won', 'twin-contracts-bought'])
  })

  test('TWIN-03: the Contracts section lists both sides', async ({ page }) => {
    await page.goto(`/authority/${AUTHORITY}/contracts`)
    const won = page.getByTestId('twin-contracts-won')
    const bought = page.getByTestId('twin-contracts-bought')
    await expect(won.locator('[data-testid^="contract-row-"]').first()).toBeVisible({ timeout: 20_000 })
    await expect(bought.locator('[data-testid^="contract-row-"]').first()).toBeVisible({ timeout: 20_000 })
    // The wins list's buyers are authorities; the purchases' counterparties are suppliers.
    await expect(won.getByRole('columnheader', { name: /Authority/ })).toBeVisible()
    await expect(bought.getByRole('columnheader', { name: /Contractor/ })).toBeVisible()
  })
})
