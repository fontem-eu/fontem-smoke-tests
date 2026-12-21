/**
 * Wikidata on profiles, end to end (gitops docs/roadmap/wikidata-enrichment.md):
 *   WIKI-01 — a lobbyist the consolidator linked by its Transparency Register
 *             id carries the item, and /api/wikidata/{qid} answers with it.
 *   WIKI-02 — the lobbyist page shows the "From Wikidata" panel, says the
 *             facts are not Dargle's, and links the item.
 *   WIKI-03 — a company linked by its LEI shows the panel on its profile,
 *             and the page asks for the company once (fontem-web #643).
 *
 * The entities are fixed on purpose and linked by register number, the
 * deterministic lane: Transparency Register 880143435725-46 is Wikidata's
 * Q131899035, and sanofi-aventis CZ's LEI is on Q30269317. If either stops
 * linking, the linker is what broke — not the test.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

const LOBBYIST = '880143435725-46'
const LOBBYIST_QID = 'Q131899035'
const COMPANY = 'c18b9045-8d0b-5f43-9fc4-3dcea71fb4d7'
const COMPANY_QID = 'Q30269317'

test.describe('Wikidata on profiles', () => {
  test('WIKI-01: a linked lobbyist carries its item, and the item answers', async ({ request }) => {
    const lobbyist = await getHonouringRateLimit(request, `/api/lobbyists/${LOBBYIST}`)
    expect(lobbyist.status()).toBe(200)
    expect((await lobbyist.json()).wikidata_qid).toBe(LOBBYIST_QID)

    // The mirror gives up on an item after 10 s and answers 503; one nobody
    // has read since the store last started can take longer than that off
    // disk (2026-12-19 and 12-21: 503 twice, then 13 ms). This is about the
    // item being there, so ask until it has been read.
    let item
    await expect.poll(async () => {
      item = await getHonouringRateLimit(request, `/api/wikidata/${LOBBYIST_QID}?lang=en`)
      return item.status()
    }, { timeout: 45_000, intervals: [1_000, 3_000] }).toBe(200)
    const body = await item.json()
    expect(body.url).toBe(`https://www.wikidata.org/wiki/${LOBBYIST_QID}`)
    // Labelled in Spanish alone: the label falls back to it, not to the id.
    expect(body.label).not.toBe(LOBBYIST_QID)
    const country = body.facts.find((f) => f.property === 'P17')
    expect(country?.values?.[0]?.label).toBe('Spain')
  })

  test('WIKI-02: the lobbyist page shows the panel, marked as not ours', async ({ page }) => {
    await page.goto(`/lobbyist/${LOBBYIST}`)
    const panel = page.getByTestId('wikidata-panel')
    await expect(panel).toBeVisible({ timeout: 20_000 })
    await expect(panel.getByRole('heading')).toHaveText(/from wikidata/i)
    await expect(panel).toContainText('Spain')
    await expect(panel).toContainText("Not checked against Dargle's sources")
    await expect(panel.getByTestId('wikidata-link'))
      .toHaveAttribute('href', `https://www.wikidata.org/wiki/${LOBBYIST_QID}`)
  })

  test('WIKI-03: a linked company shows the panel, and its page asks for it once', async ({ page }) => {
    const asked = []
    page.on('request', (req) => {
      const path = new URL(req.url()).pathname
      if (path === `/api/companies/${COMPANY}`) asked.push(path)
    })
    await page.goto(`/company/${COMPANY}/profile`)
    const panel = page.getByTestId('wikidata-panel')
    await expect(panel).toBeVisible({ timeout: 20_000 })
    await expect(panel.getByTestId('wikidata-link'))
      .toHaveAttribute('href', `https://www.wikidata.org/wiki/${COMPANY_QID}`)
    await expect(panel).toContainText('Czech Republic')
    expect(asked, 'the company page should ask for the company once').toHaveLength(1)
  })
})
