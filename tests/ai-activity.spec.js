/**
 * The administrators' record of every AI interaction (community-api
 * src/assistant/audit_log.py and /admin/ai/*, fontem-web AdminAiView), end to
 * end:
 *
 *   AI-01 — the record is the administrators' alone: a visitor gets 401 and
 *           the shared e2e account, an ordinary user, 403.
 *   AI-02 — a signed-in question on the scripted model is in the record: the
 *           question, the kept answer, the tools it ran, its answer's id, and
 *           the account that asked; the summary counts it.
 *   AI-03 — the admin page finds it by search and opens it in full.
 *   AI-04 — the privacy policy says that the administrators read it, and for
 *           how long it is kept.
 *
 * The administrator is the briefings fixture's identity (baseTest.js
 * adminToken); without one, AI-02 and AI-03 skip. The answer the suite makes is
 * deleted by its owner afterwards; its record stays, which is the point of it.
 */
import { test, expect, bootstrapToken, adminToken } from './baseTest.js'

const RUN = String(Date.now())
/** One question per test: each looks for its own row, and two tests asking the
 * same thing in one run would each find the other's too. */
const questionFor = (test) => `E2E-SCENARIO: ask-research audit ${test} ${RUN}?`

function events(body) {
  return body.split('\n\n').map((block) => {
    const name = block.split('\n').find((l) => l.startsWith('event:'))?.slice(6).trim()
    const raw = block.split('\n').find((l) => l.startsWith('data:'))?.slice(5).trim()
    if (!name) return null
    let data = {}
    try { data = raw ? JSON.parse(raw) : {} } catch { data = {} }
    return { name, data }
  }).filter(Boolean)
}

function signedOut(browser) {
  const proxy = process.env.PLAYWRIGHT_PROXY ? { proxy: { server: process.env.PLAYWRIGHT_PROXY } } : {}
  return browser.newContext({ ignoreHTTPSErrors: true, ...proxy, storageState: { cookies: [], origins: [] } })
}

/** Ask one question as the shared account on the scripted model, then remove
 * the answer. The account stays on the scripted model: the gate runs on nothing
 * else, and the local model it used to go back to no longer exists. */
async function askedOnce(request, question, body) {
  const token = await bootstrapToken()
  test.skip(!token, 'needs the signed-in account')
  const headers = { Authorization: `Bearer ${token}` }
  const chose = await request.put('/capi/assist/models', { headers, data: { model_id: 'mock-e2e' } })
  test.skip(chose.status() === 422, 'scripted model not enabled here (assistMockModel unset)')
  expect(chose.ok(), `could not select the scripted model: ${chose.status()}`).toBeTruthy()
  let answerId = null
  try {
    const res = await request.post('/capi/ask/stream', {
      headers, data: { query: question, route: 'research' }, timeout: 120_000 })
    expect(res.status()).toBe(200)
    answerId = events(await res.text()).find((e) => e.name === 'ask_answer')?.data.answer_id
    expect(answerId, 'the question was answered').toBeTruthy()
    await body(answerId)
  } finally {
    if (answerId) await request.delete(`/capi/answers/${answerId}`, { headers }).catch(() => {})
  }
}

test.describe('AI activity', () => {
  test.setTimeout(180_000)

  test('AI-01: the record is the administrators\' alone', async ({ request }) => {
    for (const path of ['/capi/admin/ai/summary', '/capi/admin/ai/interactions']) {
      expect([401, 403], `${path} for a visitor`).toContain((await request.get(path)).status())
      const token = await bootstrapToken()
      if (token) {
        const res = await request.get(path, { headers: { Authorization: `Bearer ${token}` } })
        expect(res.status(), `${path} for an ordinary account`).toBe(403)
      }
    }
  })

  test('AI-02: a signed-in question is in the record, with its answer and tools', async ({ request }) => {
    const token = adminToken()
    test.skip(!token, 'no administrator token in this run')
    const admin = { Authorization: `Bearer ${token}` }
    const question = questionFor('AI-02')
    await askedOnce(request, question, async (answerId) => {
      const listed = await request.get(`/capi/admin/ai/interactions?q=${encodeURIComponent(`audit AI-02 ${RUN}`)}`, { headers: admin })
      expect(listed.status()).toBe(200)
      const rows = (await listed.json()).interactions
      expect(rows, 'exactly this run\'s question').toHaveLength(1)
      const [row] = rows
      expect(row).toMatchObject({ surface: 'ask', asker: 'user', status: 'ok', answer_id: answerId })
      expect(row.user?.email, 'the account that asked').toBeTruthy()
      expect(row.tools).toBeGreaterThan(0)

      const detail = await (await request.get(`/capi/admin/ai/interactions/${row.id}`, { headers: admin })).json()
      expect(detail.question).toBe(question)
      expect(detail.reply.length, 'the kept answer').toBeGreaterThan(0)
      expect(detail.tools.map((t) => t.tool).length).toBe(row.tools)
      expect(detail.model, 'the model that answered').toBeTruthy()

      const summary = await (await request.get('/capi/admin/ai/summary?days=1', { headers: admin })).json()
      expect(summary.totals.by_surface.ask).toBeGreaterThanOrEqual(1)
      expect(summary.by_day.at(-1).ask).toBeGreaterThanOrEqual(1)
    })
  })

  test('AI-03: the admin page finds it and opens it in full', async ({ browser, request }) => {
    const token = adminToken()
    test.skip(!token, 'no administrator token in this run')
    const question = questionFor('AI-03')
    await askedOnce(request, question, async () => {
      const ctx = await signedOut(browser)
      try {
        // An administrator's browser, signed in from its first paint: /admin/*
        // is gated, and the gate reads the session before a refresh could
        // answer, so a session that arrives by refresh is sent to /login. The
        // page itself goes by the token; the hub's card is a unit test's.
        await ctx.addInitScript((t) => { globalThis.__FONTEM_BOOTSTRAP_TOKEN__ = t }, token)
        const page = await ctx.newPage()
        await page.goto('/admin/ai')
        await expect(page).toHaveURL(/\/admin\/ai$/)
        await expect(page.getByTestId('admin-ai-summary')).toBeVisible({ timeout: 20_000 })
        await page.getByTestId('admin-ai-search').fill(`audit AI-03 ${RUN}`)
        await page.getByTestId('admin-ai-search-go').click()
        const row = page.locator('[data-testid^="admin-ai-row-"]').filter({ hasText: question })
        await expect(row).toHaveCount(1, { timeout: 20_000 })
        await row.click()
        await expect(page.getByTestId('admin-ai-detail-question')).toHaveText(question, { timeout: 20_000 })
        await expect(page.getByTestId('admin-ai-detail-tools')).toBeVisible()
        await expect(page.getByTestId('admin-ai-detail-answer')).toBeVisible()
      } finally {
        await ctx.close()
      }
    })
  })

  test('AI-04: the privacy policy says the administrators read it, and for how long', async ({ browser }) => {
    const ctx = await signedOut(browser)
    try {
      // English whatever the browser or the address says: the text is checked in English.
      await ctx.addInitScript(() => { try { localStorage.setItem('gmr-lang', 'en') } catch { /* none */ } })
      const page = await ctx.newPage()
      await page.goto('/privacy')
      await expect(page.getByText('administrators can read everything put to the assistant')).toBeVisible({ timeout: 20_000 })
      await expect(page.getByText(/The record is kept for 12 months/)).toBeVisible()
      // And where the policy says an account can be deleted with all its data.
      await expect(page.getByText(/only exception is the record of exchanges/)).toBeVisible()
    } finally {
      await ctx.close()
    }
  })
})
