/**
 * The Ask Dargle browser extension, installed in real browsers, against this
 * environment (fontem-browser-extension, at the commit in extension.ref).
 *
 * Installed copies do not update when we deploy, so the page they open is a
 * contract: these are what notice a change to /ask breaking them before it
 * reaches production.
 *
 *   EXT-CHROMIUM-01 — installs with only its declared permissions; "Ask about
 *                     this" opens /ask with the selection, tells a visitor what
 *                     asking means, and waits for them.
 *   EXT-CHROMIUM-02 — signed in, "Is this correct?" is answered at once and
 *                     kept privately; "Ask about this" waits for the reader.
 *   EXT-FIREFOX-01  — the same install, through Firefox's real right-click
 *                     menu on selected text, and its real toolbar action.
 *   EXT-FIREFOX-02  — signed in through the login form, as in life: the menu
 *                     item asks at once, the toolbar button does not.
 *
 * Headless Chromium cannot open its native context menu, and only a real click
 * grants activeTab, so there the handlers are fired directly and the toolbar
 * reads no selection. Firefox covers both for real.
 *
 * Answers run on the scripted model, picked with E2E-SCENARIO in the text.
 * Where it isn't enabled (dast, whose models are real) the -02 tests skip, and
 * nothing here runs a model: -01 uses "Ask about this", which waits for the reader.
 */
import { test, expect, chromium } from '@playwright/test'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { bootstrapToken } from './baseTest.js'
import { Gecko } from './extensions/gecko.js'

const BASE = (process.env.BASE_URL || 'https://fontem.testing.void42.internal').replace(/\/$/, '')
const PROXY = process.env.PLAYWRIGHT_PROXY || ''
const EMAIL = process.env.TEST_EMAIL || 'researcher@fontem.eu'
const PASSWORD = process.env.TEST_PASSWORD || 'TestPass123!'
const RUN = String(Date.now())
// A set: browsers don't promise an order.
const PERMISSIONS = ['activeTab', 'contextMenus', 'scripting']
const CHECK = 'ask-dargle-check'
const ABOUT = 'ask-dargle-about'

// The image sets these, and in it nothing may quietly skip: a missing browser
// fails the gate. Unset, on a laptop, they fall back to a sibling checkout and
// skip what isn't there.
const IN_IMAGE = Boolean(process.env.EXTENSION_SRC)
const SOURCE = process.env.EXTENSION_SRC || path.resolve('../fontem-browser-extension/src')
const FIREFOX = process.env.FIREFOX_BIN || ''
const GECKODRIVER = process.env.GECKODRIVER_BIN || ''

function sourceOr(skip) {
  if (fs.existsSync(path.join(SOURCE, 'manifest.json'))) return
  if (IN_IMAGE) throw new Error(`the extension is not in the image at ${SOURCE}`)
  skip(true, `no extension checkout at ${SOURCE}`)
}

function firefoxOr(skip) {
  if (FIREFOX && fs.existsSync(FIREFOX) && GECKODRIVER && fs.existsSync(GECKODRIVER)) return
  if (IN_IMAGE) throw new Error(`Firefox or geckodriver is not in the image: ${FIREFOX} ${GECKODRIVER}`)
  skip(true, 'set FIREFOX_BIN and GECKODRIVER_BIN to run this')
}

/** A copy of the extension that talks to this environment. */
function prepared() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-dargle-'))
  fs.cpSync(SOURCE, dir, { recursive: true })
  const config = path.join(dir, 'config.js')
  if (!fs.readFileSync(config, 'utf8').includes('export const DARGLE')) {
    throw new Error('the extension no longer sets its address in config.js: update this test')
  }
  fs.writeFileSync(config, `export const DARGLE = '${BASE}'\n`)
  return dir
}

/** The shared account on the scripted model for the length of `body`. */
async function scripted(request, skip, body) {
  const headers = { Authorization: `Bearer ${await bootstrapToken()}` }
  const pick = (id) => request.put('/capi/assist/models', { headers, data: { model_id: id } })
  const chose = await pick('mock-e2e')
  skip(chose.status() === 422, 'scripted model not enabled here (assistMockModel unset)')
  expect(chose.ok(), `could not select the scripted model: ${chose.status()}`).toBeTruthy()
  const made = []
  try {
    await body(made)
  } finally {
    for (const id of made) {
      await request.delete(`/capi/answers/${id}`, { headers }).catch(() => {})
    }
    await pick('qwen3-1.7b')
  }
}

const answerId = (href) => href.split('/').pop()

test.describe('The browser extension', () => {
  test.setTimeout(240_000)

  test.describe('in Chromium', () => {
    async function launch(profile, extension) {
      const context = await chromium.launchPersistentContext(profile, {
        channel: 'chromium',
        headless: true,
        ignoreHTTPSErrors: true,
        ...(PROXY ? { proxy: { server: PROXY } } : {}),
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
      })
      const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 20_000 })
      return { context, worker }
    }

    /** Fire the handler of a menu item on selected text, and take the tab it opens. */
    async function fromMenu({ context, worker }, menuItemId, selectionText, pageUrl) {
      const opened = context.waitForEvent('page', { timeout: 20_000 })
      await worker.evaluate(async (info) => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
        chrome.contextMenus.onClicked.dispatch(info, tab)
      }, { menuItemId, selectionText, pageUrl })
      return opened
    }

    test('EXT-CHROMIUM-01: installed, it sends a selection to /ask, and waits for a visitor to ask', async () => {
      sourceOr(test.skip)
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-profile-'))
      const running = await launch(profile, prepared())
      try {
        const manifest = await running.worker.evaluate(() => chrome.runtime.getManifest())
        expect([...manifest.permissions].sort()).toEqual(PERMISSIONS)
        expect(manifest.host_permissions ?? []).toEqual([])
        const menu = await running.worker.evaluate((id) => new Promise((resolve) => {
          chrome.contextMenus.update(id, { enabled: true }, () => resolve(chrome.runtime.lastError?.message ?? 'there'))
        }), CHECK)
        expect(menu, 'the menu item was made on install').toBe('there')

        const claim = `Spain got the most ${RUN}.`
        const page = await fromMenu(running, ABOUT, claim, 'https://news.example/article?session=secret#top')
        await expect(page.getByTestId('ask-visitor-notice')).toContainText('private', { timeout: 30_000 })
        await expect(page.getByTestId('ask-quote')).toHaveValue(claim)
        await expect(page.getByTestId('ask-source')).toContainText('https://news.example/article')
        await expect(page.getByTestId('ask-source')).not.toContainText('secret')
        expect(new URL(page.url()).hash, 'the text leaves the address bar').toBe('')
        // "Ask about this" waits for the reader; no model runs here.
        await expect(page.getByTestId('ask-answer')).toHaveCount(0)

        // The toolbar button opens the page too. It reads no selection here:
        // only a real click grants activeTab.
        const opened = running.context.waitForEvent('page', { timeout: 20_000 })
        await running.worker.evaluate(async () => {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
          chrome.action.onClicked.dispatch(tab)
        })
        const blank = await opened
        await expect(blank.getByTestId('ask-form')).toBeVisible({ timeout: 30_000 })
      } finally {
        await running.context.close()
      }
    })

    test('EXT-CHROMIUM-02: signed in, "Is this correct?" is answered at once, privately', async ({ request }) => {
      sourceOr(test.skip)
      await scripted(request, test.skip, async (made) => {
        const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-profile-'))
        const running = await launch(profile, prepared())
        try {
          const token = await bootstrapToken()
          await running.context.addInitScript((t) => { globalThis.__FONTEM_BOOTSTRAP_TOKEN__ = t }, token)
          const page = await fromMenu(running, CHECK, `E2E-SCENARIO: ask-check ${RUN} Mock claim.`, 'https://news.example/a')
          const panel = page.getByTestId('ask-answer')
          await expect.poll(() => panel.getAttribute('data-state'), { timeout: 120_000 }).toMatch(/done|error/)
          expect(await panel.getAttribute('data-state')).toBe('done')
          await expect(page.getByTestId('ask-verdict-cant_check')).toBeVisible()
          await expect(page.getByTestId('answer-note')).toContainText('Only you')
          made.push(answerId(await page.getByTestId('ask-open-answer').getAttribute('href')))

          // "Ask about this" leaves the question to the reader.
          const about = await fromMenu(running, ABOUT, 'A claim.', 'https://news.example/a')
          await expect(about.getByTestId('ask-quote')).toHaveValue('A claim.', { timeout: 30_000 })
          await expect(about.getByTestId('ask-submit')).toBeVisible()
          await expect(about.getByTestId('ask-answer')).toHaveCount(0)
        } finally {
          await running.context.close()
        }
      })
    })
  })

  test.describe('in Firefox', () => {
    /** A page outside Dargle with text to select, like any article. */
    function article(text) {
      return new Promise((resolve) => {
        const server = http.createServer((_req, res) => {
          res.setHeader('content-type', 'text/html; charset=utf-8')
          res.end(`<!doctype html><title>News</title><p id="claim">${text}</p>`)
        })
        server.listen(0, '127.0.0.1', () => {
          resolve({ server, url: `http://127.0.0.1:${server.address().port}/article` })
        })
      })
    }

    async function selectClaim(gecko) {
      await gecko.exec(`
        const range = document.createRange()
        range.selectNodeContents(document.getElementById('claim'))
        const selection = getSelection()
        selection.removeAllRanges()
        selection.addRange(range)`)
    }

    /** Open the real right-click menu on the selected text and press an item. */
    async function fromRealMenu(gecko, label) {
      const before = await gecko.tabs()
      await gecko.rightClick(await gecko.find('#claim'))
      // Headless draws no popup, but Firefox builds the menu for the selection
      // as usual, and the item's command is what a click would run.
      const items = await gecko.until('the menu items', async () => {
        const found = await gecko.inChrome(`
          const win = Services.wm.getMostRecentWindow('navigator:browser')
          const menu = win.document.getElementById('contentAreaContextMenu')
          const items = [...menu.querySelectorAll('menuitem')].filter((i) => (i.label || '').includes('Dargle'))
          const hit = items.find((i) => i.label.includes(arguments[0]))
          if (hit) hit.doCommand()
          return items.map((i) => i.label)`, label)
        return found.length ? found : null
      })
      await gecko.newTab(before)
      return items
    }

    /** Firefox's own code for a click on the toolbar button, which grants activeTab. */
    async function fromToolbar(gecko, addon) {
      const before = await gecko.tabs()
      await gecko.inChrome(`
        const { ExtensionParent } = ChromeUtils.importESModule('resource://gre/modules/ExtensionParent.sys.mjs')
        const extension = ExtensionParent.GlobalManager.getExtension(arguments[0])
        const win = Services.wm.getMostRecentWindow('navigator:browser')
        extension.apiManager.global.browserActionFor(extension).triggerAction(win)`, addon)
      await gecko.newTab(before)
    }

    const fieldValue = (gecko, testid) => gecko.exec(
      'return document.querySelector(arguments[0])?.value ?? null', `[data-testid="${testid}"]`)
    const textOf = (gecko, testid) => gecko.exec(
      'return document.querySelector(arguments[0])?.textContent ?? null', `[data-testid="${testid}"]`)

    test('EXT-FIREFOX-01: the real menu and toolbar send a selection to /ask, and wait for a visitor to ask', async () => {
      sourceOr(test.skip)
      firefoxOr(test.skip)
      const claim = `Spain got the most ${RUN}.`
      const { server, url } = await article(claim)
      const gecko = await Gecko.start({ firefox: FIREFOX, geckodriver: GECKODRIVER, proxy: PROXY })
      try {
        const addon = await gecko.installAddon(prepared())
        const policy = await gecko.inChrome(`
          const p = WebExtensionPolicy.getByID(arguments[0])
          return { active: p.active, permissions: [...p.permissions], origins: p.allowedOrigins.patterns.map((m) => m.pattern) }`, addon)
        expect(policy.active).toBe(true)
        expect([...policy.permissions].sort()).toEqual(PERMISSIONS)
        // Its own files, and no site.
        expect(policy.origins.filter((o) => !o.startsWith('moz-extension://'))).toEqual([])

        const first = (await gecko.tabs())[0]
        await gecko.goto(`${url}?session=secret#top`)
        await selectClaim(gecko)
        const items = await fromRealMenu(gecko, 'Ask Dargle about this')
        expect(items).toEqual(['Is this correct? Ask Dargle', 'Ask Dargle about this…'])

        await gecko.until('the visitor notice', () => textOf(gecko, 'ask-visitor-notice'), 30_000)
        expect(await fieldValue(gecko, 'ask-quote')).toBe(claim)
        const source = await textOf(gecko, 'ask-source')
        expect(source).toContain(url)
        expect(source).not.toContain('secret')
        expect(new URL(await gecko.url()).hash, 'the text leaves the address bar').toBe('')
        expect(await gecko.find('[data-testid="ask-answer"]'), '"Ask about this" waits for the reader').toBeNull()

        await gecko.switchTo(first)
        await selectClaim(gecko)
        await fromToolbar(gecko, addon)
        await gecko.until('the selection read by the toolbar button',
          async () => (await fieldValue(gecko, 'ask-quote')) === claim, 30_000)
      } finally {
        await gecko.quit()
        server.close()
      }
    })

    test('EXT-FIREFOX-02: signed in, the menu asks at once and the toolbar does not', async ({ request }) => {
      sourceOr(test.skip)
      firefoxOr(test.skip)
      await scripted(request, test.skip, async (made) => {
        const claim = `E2E-SCENARIO: ask-check ${RUN} Mock claim.`
        const { server, url } = await article(claim)
        const gecko = await Gecko.start({ firefox: FIREFOX, geckodriver: GECKODRIVER, proxy: PROXY })
        try {
          const addon = await gecko.installAddon(prepared())
          const first = (await gecko.tabs())[0]
          await gecko.goto(`${BASE}/login`)
          const email = await gecko.until('the login form', () => gecko.find('input[type="email"]'), 30_000)
          await gecko.type(email, EMAIL)
          await gecko.type(await gecko.find('input[type="password"]'), PASSWORD)
          // Through the page, not a pointer: a cookie banner may be over the button.
          await gecko.until('being signed in', async () => {
            const button = await gecko.find('[data-testid="login-submit"]')
            if (button) await gecko.exec('document.querySelector(arguments[0])?.click()', '[data-testid="login-submit"]')
            return !(await gecko.url()).includes('/login')
          }, 30_000)

          await gecko.goto(url)
          await selectClaim(gecko)
          await fromRealMenu(gecko, 'Is this correct')
          const state = () => gecko.exec(
            `return document.querySelector('[data-testid="ask-answer"]')?.getAttribute('data-state') ?? null`)
          const finished = await gecko.until('the answer', async () => {
            const s = await state()
            return s === 'done' || s === 'error' ? s : null
          }, 120_000)
          expect(finished).toBe('done')
          expect(await gecko.find('[data-testid="ask-verdict-cant_check"]')).toBeTruthy()
          expect(await textOf(gecko, 'answer-note')).toContain('Only you')
          const href = await gecko.exec(
            `return document.querySelector('[data-testid="ask-open-answer"]')?.getAttribute('href')`)
          made.push(answerId(href))

          await gecko.switchTo(first)
          await selectClaim(gecko)
          await fromToolbar(gecko, addon)
          await gecko.until('the form with the selection',
            async () => (await fieldValue(gecko, 'ask-quote')) === claim, 30_000)
          expect(await gecko.find('[data-testid="ask-submit"]')).toBeTruthy()
          expect(await gecko.find('[data-testid="ask-answer"]'), 'the toolbar button leaves the asking to the reader').toBeNull()
        } finally {
          await gecko.quit()
          server.close()
        }
      })
    })
  })
})
