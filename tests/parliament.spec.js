/**
 * The European Parliament's debates and politicians, end to end: the loader
 * (fontem-api load_eu_parliament) puts the plenary's record into the graph,
 * /api/debates and /api/politicians serve it, and the web shows it.
 *
 *   PARL-01: the API lists debates with people who spoke in them.
 *   PARL-02: from the menu to a debate, to someone who spoke in it, to how
 *            they voted.
 *   PARL-03: the petitions page ends with the latest debates.
 *
 * The test environment holds some sittings, not all: nothing here names one.
 */
import { test, expect } from './baseTest.js'
import { getHonouringRateLimit } from './rateLimit.js'

test.describe('European Parliament', () => {
  test('PARL-01: the API lists debates with people who spoke in them', async ({ request }) => {
    const list = await getHonouringRateLimit(request, '/api/debates?limit=5&lang=pt')
    expect(list.status(), await list.text()).toBe(200)
    const { total, results } = await list.json()
    expect(total).toBeGreaterThan(20)
    const dates = results.map((d) => d.date)
    expect(dates, 'newest first').toEqual([...dates].sort().reverse())
    const held = results.find((d) => d.speakers > 0)
    expect(held, 'no debate has a speaker').toBeTruthy()

    const speeches = await getHonouringRateLimit(request, `/api/debates/${held.debate_id}/speeches?limit=5`)
    const said = (await speeches.json()).results
    expect(said.length).toBeGreaterThan(0)
    for (const s of said) {
      expect(s.text, `${s.speech_id} has no text`).toBeTruthy()
      expect(s.speaker.person_id).toMatch(/^\d+$/)
    }
  })

  test('PARL-02: from the menu to a debate, to a politician and how they voted', async ({ page }) => {
    // The menu's entry is the EU Parliament page (fontem-web 39cdc2b8); its
    // Debates tab has the latest and links all of them.
    await page.goto('/')
    await page.getByTestId('nav-parliament').click()
    await page.waitForURL('**/parliament')
    await page.getByTestId('parliament-tab-debates').click()
    await page.getByTestId('parliament-all-debates').click()
    await page.waitForURL('**/debates')
    const debates = page.getByTestId('debate-row')
    await expect(debates.first()).toBeVisible({ timeout: 20_000 })
    await debates.first().getByRole('link').click()
    await page.waitForURL(/\/debates\/MTG-PL-/)
    await expect(page.getByTestId('debate-title')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('debate-groups').locator('li').first()).toBeVisible()

    // Someone with a group: a commissioner has none, and does not vote.
    const member = page.getByTestId('debate-speech').filter({ has: page.getByTestId('group-badge') }).first()
    const name = await member.getByTestId('politician-name').innerText()
    await member.locator('a[href^="/politician/"]').click()
    await page.waitForURL('**/politician/*')
    await expect(page.getByTestId('politician-view').getByRole('heading', { level: 1 })).toHaveText(name, { timeout: 20_000 })
    await expect(page.getByTestId('politician-speech').first()).toBeVisible()

    await page.getByTestId('politician-tab-votes').click()
    await page.getByTestId('politician-every-vote').check()
    await expect(page.getByTestId('vote-position').first()).toHaveText(/^(For|Against|Abstained)$/, { timeout: 20_000 })
  })

  test('PARL-03: the petitions page ends with the latest debates', async ({ page }) => {
    await page.goto('/petitions')
    const section = page.getByTestId('section-debates')
    await expect(section.getByTestId('debate-row').first()).toBeVisible({ timeout: 20_000 })
    await expect(section.getByTestId('all-debates')).toHaveAttribute('href', '/debates')
  })
})
