/**
 * Password recovery and address confirmation, end to end, in a real browser
 * — the two flows a person cannot get past without a mail.
 *
 * Testing and staging send mail for real, with production's exact request,
 * to the e2e mailbox (community-api /mock-mail, mounted where MAIL_MOCK is
 * set) instead of Brevo. These tests read it back through the cluster
 * service address (MAIL_MOCK_URL, set by deployment/e2e-job.yaml; the
 * public host answers 404 for it) and follow the links in the mail.
 *
 *   RESET-01 — a reader who forgot their password asks from the login page,
 *              gets the mail, sets a new password from its link and signs
 *              in with it.
 *   RESET-02 — the link works once.
 *   RESET-03 — a reset signs out every session the account had.
 *   RESET-04 — after a reset the previous password is refused, the new one
 *              works.
 *   RESET-05 — an unknown address gets the same answer (with the quiet
 *              note about the daily limit), and no mail.
 *   RESET-06 — an account is sent at most three links a day: the fourth
 *              request is answered the same and sends nothing.
 *   RESET-07 — a password bcrypt cannot take (over 72 bytes) is refused
 *              with a message, and the link still works afterwards.
 *   VERIFY-01 — registering sends a confirmation mail whose link confirms
 *               the address.
 *
 * Each run recovers an account of its own, registered in RESET-01 and
 * deleted when the run ends, as VERIFY-01 does with the one it registers:
 * runs leave no users behind, and none of them eats into another's quota
 * (three links a day per account would otherwise stop the gate on the
 * second run of the day).
 */
import { test, expect } from './baseTest.js'
import { request as playwrightRequest } from '@playwright/test'

const MAILBOX = process.env.MAIL_MOCK_URL
const RUN = String(Date.now())
const ACCOUNT = `password-reset-${RUN}@example.com`
const NEW_PASSWORD = `Recovered-${RUN}`
const RESET_SUBJECT = 'Reset your Dargle password'
const CONFIRM_SUBJECT = 'Confirm your Dargle email'
const ANON = { storageState: { cookies: [], origins: [] } }

// Shared between the serial tests below.
let resetLink = ''
let since = ''
// What the account's password is now, so the run can delete it at the end.
let current = `Initial-${RUN}`

test.describe.configure({ mode: 'serial' })

test.beforeAll(() => {
  // Not a skip: a gate that quietly stops testing recovery is worse than
  // one that fails. Locally, port-forward community-api and set it.
  if (!MAILBOX) {
    throw new Error('MAIL_MOCK_URL is not set: the e2e Job must pass the mailbox address '
      + '(deployment/e2e-job.yaml); locally, port-forward community-api :8001 and set '
      + 'MAIL_MOCK_URL=http://localhost:8001/mock-mail')
  }
})

test.afterAll(async ({ baseURL }) => {
  const api = await playwrightRequest.newContext({ baseURL, ignoreHTTPSErrors: true })
  try {
    const login = await api.post('/capi/auth/login', { data: { email: ACCOUNT, password: current } })
    if (login.ok()) {
      const token = (await login.json()).access_token
      await api.delete('/capi/users/me', { headers: { Authorization: `Bearer ${token}` } })
    }
  } finally {
    await api.dispose()
  }
})

/** Mail for `to` with `subject` that arrived after `after` (ISO), newest first. */
async function mailFor(to, subject, after) {
  const box = await playwrightRequest.newContext({ baseURL: `${MAILBOX}/` })
  try {
    const res = await box.get('messages', { params: { to } })
    expect(res.status(), `mailbox: HTTP ${res.status()}`).toBe(200)
    return (await res.json()).filter(
      (m) => m.subject === subject && Date.parse(m.created_at) >= Date.parse(after))
  } finally {
    await box.dispose()
  }
}

/** Wait for the mail to arrive (the send happens before the API answers,
 *  but give the round trip room). */
async function awaitMail(to, subject, after) {
  let found = []
  await expect.poll(async () => {
    found = await mailFor(to, subject, after)
    return found.length
  }, { timeout: 30_000, message: `no "${subject}" mail for ${to}` }).toBeGreaterThan(0)
  return found[0]
}

function linkIn(mail, path) {
  const m = mail.text.match(new RegExp(`https?://[^\\s"<>]+${path}\\?token=[A-Za-z0-9_-]+`))
  expect(m, `no ${path} link in the mail`).toBeTruthy()
  return m[0]
}

/** The mailbox clock and ours can disagree by a little; ask for mail from a
 *  few seconds before, and tell runs apart by subject and recipient. */
function nowMinus(seconds) {
  return new Date(Date.now() - seconds * 1000).toISOString()
}

test('RESET-01: a forgotten password is recovered through the mail, in the browser', async ({ browser, request, baseURL }) => {
  test.setTimeout(120_000)
  // Its password is never used to get in — recovering it is the test.
  const reg = await request.post('/capi/auth/register',
    { data: { email: ACCOUNT, password: current, name: 'Recovery Tester' } })
  expect([200, 201]).toContain(reg.status())

  const context = await browser.newContext(ANON)
  const page = await context.newPage()
  try {
    since = nowMinus(5)
    await page.goto('/login')
    await page.click('[data-testid="login-forgot-link"]')
    await expect(page).toHaveURL(/\/forgot-password/)
    await page.fill('[data-testid="forgot-email"]', ACCOUNT)
    await page.click('[data-testid="forgot-submit"]')
    await expect(page.locator('[data-testid="forgot-confirmation"]')).toBeVisible({ timeout: 15_000 })

    const mail = await awaitMail(ACCOUNT, RESET_SUBJECT, since)
    expect(mail.from).toEqual({ email: 'noreply@dargle.eu', name: 'Dargle' })
    resetLink = linkIn(mail, '/reset-password')
    // The link leads back to this environment, not to production.
    expect(new URL(resetLink).origin).toBe(new URL(baseURL).origin)

    await page.goto(resetLink)
    await page.fill('[data-testid="reset-password"]', NEW_PASSWORD)
    await page.fill('[data-testid="reset-confirm"]', NEW_PASSWORD)
    await page.click('[data-testid="reset-submit"]')
    await expect(page.locator('[data-testid="reset-done"]')).toBeVisible({ timeout: 15_000 })
    current = NEW_PASSWORD

    // And the reader gets in with it, through the login form.
    await page.waitForURL(/\/login/, { timeout: 15_000 })
    await page.fill('[data-testid="login-email"]', ACCOUNT)
    await page.fill('[data-testid="login-password"]', NEW_PASSWORD)
    await page.click('[data-testid="login-submit"]')
    await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15_000 })
  } finally {
    await context.close()
  }
})

test('RESET-02: the link works once', async ({ browser }) => {
  expect(resetLink, 'RESET-01 must have produced a link').toBeTruthy()
  const context = await browser.newContext(ANON)
  const page = await context.newPage()
  try {
    await page.goto(resetLink)
    await page.fill('[data-testid="reset-password"]', `Again-${RUN}`)
    await page.fill('[data-testid="reset-confirm"]', `Again-${RUN}`)
    await page.click('[data-testid="reset-submit"]')
    await expect(page.locator('[data-testid="reset-error"]')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-testid="reset-done"]')).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('RESET-03: a reset signs out every session the account had', async ({ baseURL }) => {
  // A session opened before the reset...
  const session = await playwrightRequest.newContext({ baseURL, ignoreHTTPSErrors: true })
  try {
    const login = await session.post('/capi/auth/login', { data: { email: ACCOUNT, password: NEW_PASSWORD } })
    expect(login.status()).toBe(200)
    expect((await session.post('/capi/auth/refresh')).status()).toBe(200)

    // ...dies when the password is reset (through the API this time).
    const after = nowMinus(5)
    expect((await session.post('/capi/auth/forgot', { data: { email: ACCOUNT } })).status()).toBe(200)
    const link = linkIn(await awaitMail(ACCOUNT, RESET_SUBJECT, after), '/reset-password')
    const token = new URL(link).searchParams.get('token')
    const reset = await session.post('/capi/auth/reset', { data: { token, new_password: `${NEW_PASSWORD}-b` } })
    expect(reset.status()).toBe(200)
    current = `${NEW_PASSWORD}-b`
    expect((await session.post('/capi/auth/refresh')).status()).toBe(401)
  } finally {
    await session.dispose()
  }
})

test('RESET-04: after a reset the previous password is refused, the new one works', async ({ request }) => {
  // RESET-03 replaced NEW_PASSWORD (set in RESET-01) with NEW_PASSWORD-b.
  const previous = await request.post('/capi/auth/login', { data: { email: ACCOUNT, password: NEW_PASSWORD } })
  expect(previous.status()).toBe(401)
  const current = await request.post('/capi/auth/login', { data: { email: ACCOUNT, password: `${NEW_PASSWORD}-b` } })
  expect(current.status()).toBe(200)
})

test('RESET-05: an unknown address gets the same answer, and no mail', async ({ browser }) => {
  const nobody = `nobody-${RUN}@example.com`
  const context = await browser.newContext(ANON)
  const page = await context.newPage()
  try {
    const after = nowMinus(5)
    await page.goto('/forgot-password')
    await page.fill('[data-testid="forgot-email"]', nobody)
    await page.click('[data-testid="forgot-submit"]')
    await expect(page.locator('[data-testid="forgot-confirmation"]')).toBeVisible({ timeout: 15_000 })
    // The same page tells anyone still waiting about the daily limit, and
    // where to write (web #661).
    await expect(page.locator('[data-testid="forgot-limit-hint"] a'))
      .toHaveAttribute('href', 'mailto:team@dargle.eu')
    // Give a send every chance to land before asserting there was none.
    await page.waitForTimeout(3_000)
    expect(await mailFor(nobody, RESET_SUBJECT, after)).toHaveLength(0)
  } finally {
    await context.close()
  }
})

test('RESET-06: an account is sent at most three reset links a day', async ({ request }) => {
  // RESET-01 and RESET-03 each had a link sent: this is the third, and the
  // last one today.
  const after = nowMinus(5)
  expect((await request.post('/capi/auth/forgot', { data: { email: ACCOUNT } })).status()).toBe(200)
  resetLink = linkIn(await awaitMail(ACCOUNT, RESET_SUBJECT, after), '/reset-password')

  // The fourth gets the same answer, and nothing is sent: the account is
  // this run's own, so every reset mail it ever had is one of these. (Not
  // a time window — the mailbox's clock and this one can disagree by more
  // than the gap between the third request and the fourth.)
  const fourth = await request.post('/capi/auth/forgot', { data: { email: ACCOUNT } })
  expect(fourth.status()).toBe(200)
  expect(await fourth.json()).toEqual({ ok: true })
  await new Promise((resolve) => { setTimeout(resolve, 3_000) })
  expect(await mailFor(ACCOUNT, RESET_SUBJECT, new Date(0).toISOString())).toHaveLength(3)
})

test('RESET-07: a password over 72 bytes is refused, and the link survives it', async ({ browser }) => {
  expect(resetLink, 'RESET-06 must have produced a link').toBeTruthy()
  const context = await browser.newContext(ANON)
  const page = await context.newPage()
  try {
    // RESET-06's refused request left the third link working.
    const tooLong = 'correct horse battery staple '.repeat(3)
    await page.goto(resetLink)
    await page.fill('[data-testid="reset-password"]', tooLong)
    await page.fill('[data-testid="reset-confirm"]', tooLong)
    await page.click('[data-testid="reset-submit"]')
    await expect(page.locator('[data-testid="reset-error"]')).toContainText('too long', { timeout: 15_000 })

    const fits = `${NEW_PASSWORD}-c`
    await page.fill('[data-testid="reset-password"]', fits)
    await page.fill('[data-testid="reset-confirm"]', fits)
    await page.click('[data-testid="reset-submit"]')
    await expect(page.locator('[data-testid="reset-done"]')).toBeVisible({ timeout: 15_000 })
    current = fits
  } finally {
    await context.close()
  }
})

test('VERIFY-01: registering sends a confirmation whose link confirms the address', async ({ browser, request }) => {
  const email = `verify-${RUN}@example.com`
  const after = nowMinus(5)
  const reg = await request.post('/capi/auth/register',
    { data: { email, password: `Verify-${RUN}`, name: 'Verify Tester' } })
  expect([200, 201]).toContain(reg.status())

  const link = linkIn(await awaitMail(email, CONFIRM_SUBJECT, after), '/verify-email')
  const context = await browser.newContext(ANON)
  const page = await context.newPage()
  try {
    await page.goto(link)
    await expect(page.locator('[data-testid="verify-email-continue"]')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-testid="verify-email-error"]')).toHaveCount(0)
  } finally {
    await context.close()
    // Leave nothing behind: the account goes, as its owner would remove it.
    const login = await request.post('/capi/auth/login', { data: { email, password: `Verify-${RUN}` } })
    if (login.ok()) {
      const token = (await login.json()).access_token
      await request.delete('/capi/users/me', { headers: { Authorization: `Bearer ${token}` } })
    }
  }
})
