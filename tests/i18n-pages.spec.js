/**
 * No untranslated platform text on the main pages (fontem-web src/i18nAudit.js).
 *
 * The platform speaks 24 languages, and English kept showing through: text
 * written straight into a template, labels a script built, errors the server
 * sent, a map's own buttons. Lint catches the first; nothing caught the rest
 * until a page was looked at in another language. This looks.
 *
 * With localStorage 'dargle-i18n-audit' set, the web notes every string
 * vue-i18n produces and every string in a successful JSON response (data:
 * names, titles, what people wrote), and `__dargleI18nAudit.scan()` lists
 * the text on screen that is neither, with where it is. Each page here is
 * opened in German and must list nothing.
 *
 *   I18N-PAGES-01..  signed out: the landing page, the sign-in page, the
 *                    public lists and an entity of each kind;
 *   I18N-PAGES-20..  signed in: the account, the user's own pages, a story.
 *
 * A finding names the text, the words that gave it away, the nearest
 * data-testid and a short element path. Fix it in the web: put the text
 * through vue-i18n, or mark text that is not to be translated (a name, an
 * identifier) translate="no", or content people wrote data-i18n-content.
 * Read-only: nothing here writes.
 */
import { test, expect } from './baseTest.js'

const LANG = 'de'
// Fixed entities other specs use too (live-notifications, wikidata).
const GRANT = 'Q7447902'
const COMPANY = 'c18b9045-8d0b-5f43-9fc4-3dcea71fb4d7'
const PETITION = 'ECI(2025)000005'
// Signed out for real: the config hands every context the shared account's
// cookies, and baseTest injects its token unless the page carries
// baseTest's anonymous marker from the first load on.
const ORIGIN = new URL(process.env.BASE_URL || 'https://fontem.testing.void42.internal').origin
const ANONYMOUS = {
  storageState: { cookies: [], origins: [{ origin: ORIGIN, localStorage: [{ name: '__smoke_anon__', value: '1' }] }] },
}

async function auditOn(page) {
  await page.addInitScript((lang) => {
    localStorage.setItem('gmr-lang', lang)
    localStorage.setItem('dargle-i18n-audit', '1')
  }, LANG)
}

/** Open `path` in German with the check on, and list what is untranslated. */
async function untranslated(page, path) {
  await page.goto(path, { waitUntil: 'load' })
  await page.waitForFunction(() => Boolean(globalThis.__dargleI18nAudit), null, { timeout: 15_000 })
    .catch(() => { throw new Error('the page check is not in this build of fontem-web (src/i18nAudit.js)') })
  await expect(page.locator('html')).toHaveAttribute('lang', LANG)
  // Until nothing has been fetched for 1.5 s. A signed-in page holds the
  // live-updates stream open; the check counts a request as done once its
  // answer arrives, so the stream does not keep it waiting.
  await page.waitForFunction(() => globalThis.__dargleI18nAudit.quietFor() > 1500, null,
    { timeout: 30_000, polling: 250 })
  const { findings, translated } = await page.evaluate(() => ({
    findings: globalThis.__dargleI18nAudit.scan(),
    translated: globalThis.__dargleI18nAudit.translated.size,
  }))
  // A page that translated nothing was not checked: the hook is not wired.
  expect(translated, `${path}: vue-i18n produced nothing the check saw`).toBeGreaterThan(5)
  return findings
}

function report(path, findings) {
  return `${path} shows ${findings.length} untranslated text(s):\n` + findings.map((f) =>
    `  ${JSON.stringify(f.text)}${f.attr ? ` [${f.attr}]` : ''} — words: ${f.words.join(' ')}` +
    ` — ${f.testid ? `testid ${f.testid}, ` : ''}${f.where}`).join('\n')
}

async function expectTranslated(page, path) {
  const findings = await untranslated(page, path)
  expect(findings, report(path, findings)).toEqual([])
}

/** No session: the web keeps the signed-in user under 'fontem-user'. */
async function expectAnonymous(page) {
  expect(await page.evaluate(() => localStorage.getItem('fontem-user')), 'this page is signed in').toBeNull()
}

/** The first link on `path` whose href starts with `prefix`. */
async function firstLink(page, path, prefix) {
  await page.goto(path, { waitUntil: 'load' })
  const link = page.locator(`a[href^="${prefix}"]`).first()
  // Attached is enough: only the link's href is needed.
  await expect(link, `no ${prefix} link on ${path}`).toBeAttached({ timeout: 30_000 })
  return link.getAttribute('href')
}

test.describe('Platform text is translated (signed out)', () => {
  test.use(ANONYMOUS)
  test.beforeEach(async ({ page }) => auditOn(page))

  const pages = [
    ['I18N-PAGES-01', '/'],
    ['I18N-PAGES-02', '/login'],
    ['I18N-PAGES-03', '/about'],
    ['I18N-PAGES-04', '/sources'],
    ['I18N-PAGES-05', '/stories-feed'],
    ['I18N-PAGES-06', '/countries'],
    ['I18N-PAGES-07', '/country/DEU'],
    ['I18N-PAGES-08', '/petitions'],
    ['I18N-PAGES-09', `/petitions/${PETITION}`],
    ['I18N-PAGES-10', '/discussions'],
    ['I18N-PAGES-11', `/grant/${GRANT}`],
    ['I18N-PAGES-12', `/company/${COMPANY}/profile`],
    ['I18N-PAGES-13', '/atlas'],
    ['I18N-PAGES-14', '/help'],
    ['I18N-PAGES-15', '/privacy'],
    // A member state's Taxes & budget (with its Recovery Fund recipients) and
    // Ownership tabs: Latvia has both the RRF list and its register loaded.
    ['I18N-PAGES-28', '/country/LVA/finance'],
    ['I18N-PAGES-29', '/country/LVA/ownership'],
    ['I18N-PAGES-30', '/debates'],
  ]
  for (const [id, path] of pages) {
    test(`${id}: ${path}`, async ({ page }) => {
      await expectTranslated(page, path)
      await expectAnonymous(page)
    })
  }

  test('I18N-PAGES-16: a contract and its authority', async ({ page }) => {
    const contract = await firstLink(page, `/company/${COMPANY}/contracts`, '/contract/')
    await expectTranslated(page, contract)
    const authority = await firstLink(page, contract, '/authority/')
    await expectTranslated(page, authority)
  })

  test('I18N-PAGES-31: a debate and someone who spoke in it', async ({ page }) => {
    const debate = await firstLink(page, '/debates', '/debates/')
    await expectTranslated(page, debate)
    const politician = await firstLink(page, debate, '/politician/')
    await expectTranslated(page, `${politician}?tab=votes`)
    await expectTranslated(page, politician)
  })
})

test.describe('Platform text is translated (signed in)', () => {
  test.beforeEach(async ({ page }) => auditOn(page))

  const pages = [
    ['I18N-PAGES-20', '/account'],
    ['I18N-PAGES-21', '/feed'],
    ['I18N-PAGES-22', '/my-stories'],
    ['I18N-PAGES-23', '/my-reports'],
    ['I18N-PAGES-24', '/ai-usage'],
    ['I18N-PAGES-25', '/answers'],
    ['I18N-PAGES-26', '/studio'],
  ]
  for (const [id, path] of pages) {
    test(`${id}: ${path}`, async ({ page }) => expectTranslated(page, path))
  }

  test('I18N-PAGES-27: a published story', async ({ page }) => {
    const story = await firstLink(page, '/stories-feed', '/stories/')
    await expectTranslated(page, story)
  })


})
