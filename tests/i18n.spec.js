/**
 * Language-switch e2e smoke test.
 *
 * Catches the class of regressions introduced when fontem-web went
 * from one locale (English) to twenty-four: hydration must not crash
 * under strict CSP, switching to a non-English locale must actually
 * change labels on screen, and the pick must persist across reloads.
 *
 * The unit tests pin the i18n message catalogues; this spec pins
 * everything the *deployed bundle* has to get right end-to-end —
 * vue-i18n's message compiler (CSP-safe), the `app.provide('fontem-
 * i18n', …)` wiring, and the per-route document.title swap on locale
 * change.
 *
 * Run: BASE_URL=https://fontem.testing.void42.internal npx playwright test i18n.spec.js
 */
import { test, expect, devices } from '@playwright/test'

// Three locales, each with one label the user actually sees on the
// landing page. Pinned against src/locales/<code>.json in fontem-web.
//
// The home <title> is the brand line, which stays in English in every
// language, so it can no longer show a missing translation. The description
// useDocumentMeta writes beside it can: `descriptionContains` fails on an
// English fallback, which is the whole point of asserting per locale.
const LOCALES = [
  {
    code: 'de',
    descriptionContains: 'verknüpft mit den Primärquellen',
    feedSubContains: 'neueste zuerst',
    pluralZero: 'keine Aufträge',
    pluralOne: '1 Auftrag',
    pluralMany: '5 Aufträge',
  },
  {
    code: 'fr',
    descriptionContains: 'reliés à leurs sources primaires',
    feedSubContains: 'les plus récents d\'abord',
    pluralZero: 'aucun marché',
    pluralOne: '1 marché',
    pluralMany: '5 marchés',
  },
  {
    code: 'pt',
    descriptionContains: 'ligados às suas fontes primárias',
    feedSubContains: 'primeiro os mais recentes',
    pluralZero: 'sem contratos',
    pluralOne: '1 contrato',
    pluralMany: '5 contratos',
  },
]

// Reset to a clean English session before every test so prior runs
// don't leak `gmr-lang` into a fresh assertion.
test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => {
    localStorage.removeItem('gmr-lang')
  })
})

// No `networkidle` in this file: a signed-in page holds the live-updates stream
// (/capi/live) open for as long as it is shown, so the network is never idle.
// These tests passed while the shared test session was being lost on its first
// refresh, which left them signed out; with the session kept they timed out on
// every page. Each assertion below waits for what it checks.
test('English landing renders without hydration crash', async ({ page }) => {
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  await page.goto('/', { waitUntil: 'domcontentloaded' })

  // Hydration wipes #app to empty on the regression that motivated this
  // test — the bundle must keep the SSR HTML reactive.
  await expect(page.getByTestId('app-nav')).toBeVisible()
  await expect(page).toHaveTitle(/Dargle/)

  // The three plural badges from I18nPluralProbe are the canonical
  // "did vue-i18n hydrate at all" check — strings the unit tests pin.
  await expect(page.getByTestId('i18n-plural-zero')).toContainText('no contracts')
  await expect(page.getByTestId('i18n-plural-one')).toContainText('1 contract')
  await expect(page.getByTestId('i18n-plural-many')).toContainText('5 contracts')

  expect(pageErrors, `unexpected pageerrors: ${pageErrors.join(' | ')}`).toEqual([])
})

for (const loc of LOCALES) {
  test(`switching to ${loc.code} updates labels, plural forms and page metadata`, async ({ page }) => {
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(e.message))

    // Language now lives on the /account settings screen (the top-right
    // menu was slimmed to profile/auth actions only).
    await page.goto('/account', { waitUntil: 'domcontentloaded' })
    await page.getByTestId('account-lang-picker').selectOption(loc.code)

    // The lang attribute on <html> is the synchronous side effect of
    // useLang.applyLang — a fast assertion that the switch fired
    // before we wait on the slower async locale load.
    await expect.poll(
      () => page.evaluate(() => document.documentElement.lang),
      { timeout: 5000 },
    ).toBe(loc.code)

    // Back to the home page for the plural probes + document.title.
    await page.goto('/', { waitUntil: 'domcontentloaded' })

    // Plural badges re-render once setLocaleMessage resolves and the
    // watcher ticks; this is the assertion that pins the CSP / new
    // Function regression. Reads the *displayed* text after the
    // locale switch.
    await expect(page.getByTestId('i18n-plural-zero')).toContainText(loc.pluralZero)
    await expect(page.getByTestId('i18n-plural-one')).toContainText(loc.pluralOne)
    await expect(page.getByTestId('i18n-plural-many')).toContainText(loc.pluralMany)

    // useDocumentMeta writes both from meta.*.home. The title is the same
    // everywhere on purpose; the description is pinned per locale so a
    // missing translation surfaces as a failure, not a silent fall-back to
    // English.
    await expect.poll(
      () => page.title(),
      { timeout: 5000 },
    ).toBe('Dargle — Europe, on the record.')
    await expect.poll(
      () => page.locator('meta[name="description"]').getAttribute('content'),
      { timeout: 5000 },
    ).toContain(loc.descriptionContains)

    // A second i18n-driven label that lives in body content — proves
    // template strings (not just <head>) re-render.
    // `/` is the MIXED landing feed, whose subtitle says what the site is.
    // The stories-only view (?show=stories) has its own wording; these
    // expectations follow the unfiltered feed, where this test navigates.
    const feedSub = page.locator('.feed-sub').first()
    await expect(feedSub).toContainText(loc.feedSubContains)

    expect(pageErrors, `unexpected pageerrors after switch to ${loc.code}: ${pageErrors.join(' | ')}`).toEqual([])

    // Persistence across reload — gmr-lang in localStorage should keep
    // the locale, and the same labels should render on the fresh page.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect.poll(
      () => page.evaluate(() => document.documentElement.lang),
      { timeout: 5000 },
    ).toBe(loc.code)
    await expect(page.getByTestId('i18n-plural-many')).toContainText(loc.pluralMany)
  })
}

// A reader who opened the site in the wrong language did not find how to
// change it (2026-12-05): on a phone it sat behind the drawer's "Log in ·
// Preferences". A visitor now has a globe, the theme switch and log in as a
// door icon in the bar, on every width. Here, not in mobile.spec.js: the gate
// runs the chromium project only, so the phone is this test's own context.
test('I18N-GLOBE-01: a visitor on a phone changes the language from the globe', async ({ browser }) => {
  // Signed out, first visit, with the cookie banner still up, as that
  // reader would be. iPhone 13's size and touch, in this project's Chromium
  // (a context ignores the descriptor's defaultBrowserType).
  const proxy = process.env.PLAYWRIGHT_PROXY ? { proxy: { server: process.env.PLAYWRIGHT_PROXY } } : {}
  const ctx = await browser.newContext({
    ...devices['iPhone 13'], ...proxy, ignoreHTTPSErrors: true, locale: 'fr-FR',
    storageState: { cookies: [], origins: [] },
  })
  try {
    const pg = await ctx.newPage()
    await pg.goto('/')
    await expect(pg.getByTestId('app-header')).toBeVisible({ timeout: 20_000 })
    test.skip(await pg.getByTestId('header-lang').count() === 0,
      'this fontem-web predates the visitor header buttons')
    await expect(pg.locator('html')).toHaveAttribute('lang', 'fr')
    for (const id of ['header-lang', 'header-theme', 'header-login']) {
      await expect(pg.getByTestId(id)).toBeVisible()
    }

    await pg.getByTestId('header-lang').click()
    await expect(pg.getByTestId('header-lang-menu')).toBeVisible()
    await expect(pg.getByTestId('header-lang-fr')).toHaveAttribute('aria-checked', 'true')
    await pg.getByTestId('header-lang-pt').click()
    await expect(pg.locator('html')).toHaveAttribute('lang', 'pt')
    await expect(pg.getByTestId('header-lang-menu')).toHaveCount(0)
    expect(await pg.evaluate(() => localStorage.getItem('gmr-lang'))).toBe('pt')
    await expect(pg.getByTestId('header-login')).toHaveAttribute('aria-label', 'Iniciar sessão / Registar')

    const dark = () => pg.evaluate(() => document.documentElement.classList.contains('dark'))
    const before = await dark()
    await pg.getByTestId('header-theme').click()
    await expect.poll(dark).toBe(!before)

    // Both survive a reload: they were picks, not detections.
    await pg.reload()
    await expect(pg.locator('html')).toHaveAttribute('lang', 'pt')
    await expect.poll(dark).toBe(!before)
  } finally {
    await ctx.close()
  }
})
