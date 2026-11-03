/**
 * Ask Dargle — the search bar's questions, answered and kept as structured
 * answers at /answers/<id> (community-api src/ask, fontem-web AskAnswer,
 * AnswerView, AnswersNav).
 *
 *   ASK-01 — the router: a name stays a lookup, a question is answered, a
 *            greeting is neither. Routing runs no model.
 *   ASK-02 — a signed-out question: the answer streams above the results
 *            and is public at its own address, owned by nobody. An ordinary
 *            account can neither revise nor delete it. (testing and staging
 *            answer visitors with mock-e2e; elsewhere this skips.)
 *   ASK-03 — a signed-in answer is private, with its chart; a new version
 *            from feedback keeps the chart and the first version stays
 *            readable; publishing makes it public, unpublishing private.
 *   ASK-04 — a fact check records its verdict.
 *   ASK-05 — a visitor's question the check blocks gets no answer.
 *   ASK-06 — signed in, in the browser: the question appears under Answers
 *            in the rail, and its page asks for and shows a new version.
 *   ASK-07 — an administrator removes, restores, revises and deletes a
 *            visitor's answer, and lets out one the check held.
 *   ASK-08 — the same, in the browser: an administrator's answer page has
 *            the moderation controls, and removing takes the answer down.
 *   ASK-09 — /ask, where the browser extension and the phone's share sheet
 *            send selected text: a visitor is told it will be public and
 *            chooses; signed in, "Is this correct?" asks at once; the text
 *            leaves the address bar either way.
 *   ASK-10 — the share target: the manifest registers /ask, and the page is
 *            kept out of indexes.
 *
 * The administrator is the briefings fixture's identity, which the gate's
 * seed-briefings step makes an admin and whose token it hands over
 * (baseTest.js adminToken). Without one, ASK-07 and ASK-08 skip. Visitors'
 * answers the suite makes are deleted with it, so they do not pile up in
 * testing's and staging's public lists.
 *
 * The scripted turns are picked by the marker "E2E-SCENARIO: <name>"
 * (community-api src/assistant/mock_llm.py: ask-research, ask-anonymous,
 * ask-check, ask-revise; the last marker in a message wins, so feedback can
 * name its own script). The question check is the scripted moderator:
 * "E2E-MODERATE:block" in a question blocks it. The shared account is put
 * back on its default model, and every signed-in answer is deleted, whatever
 * the assertions did.
 */
import { test, expect, bootstrapToken, adminToken } from './baseTest.js'

const RUN = String(Date.now())

/** The events of an SSE body, in order. */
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

const byName = (seen) => Object.fromEntries(seen.map((e) => [e.name, e.data]))

async function asScripted(request, body) {
  const token = await bootstrapToken()
  const headers = { Authorization: `Bearer ${token}` }
  const pick = (id) => request.put('/capi/assist/models', { headers, data: { model_id: id } })
  const chose = await pick('mock-e2e')
  test.skip(chose.status() === 422, 'scripted model not enabled here (assistMockModel unset)')
  expect(chose.ok(), `could not select the scripted model: ${chose.status()}`).toBeTruthy()
  const made = []
  try {
    await body(headers, made)
  } finally {
    for (const id of made) {
      await request.delete(`/capi/answers/${id}`, { headers }).catch(() => {})
    }
    await pick('qwen3-1.7b')
  }
}

/** Delete visitors' answers as the administrator, where there is one. */
async function sweepVisitorAnswers(request, ids) {
  const token = adminToken()
  if (!token) return
  for (const id of ids) {
    await request.delete(`/capi/answers/${id}`, { headers: { Authorization: `Bearer ${token}` } })
      .catch(() => {})
  }
}

/** A visitor's answer made over the API, on the scripted visitor model. */
async function visitorAnswer(request, question) {
  const res = await request.post('/capi/ask/stream', {
    data: { query: question, route: 'research' }, timeout: 120_000 })
  if (res.status() !== 200) return { status: res.status() }
  const by = byName(events(await res.text()))
  return { status: 200, id: by.ask_answer?.answer_id, visibility: by.ask_answer?.visibility, by }
}

function signedOut(browser) {
  const proxy = process.env.PLAYWRIGHT_PROXY ? { proxy: { server: process.env.PLAYWRIGHT_PROXY } } : {}
  return browser.newContext({ ignoreHTTPSErrors: true, ...proxy, storageState: { cookies: [], origins: [] } })
}

test.describe('Ask Dargle', () => {
  test.setTimeout(180_000)

  test('ASK-01: names stay lookups, questions are answered, greetings are neither', async ({ request }) => {
    const route = async (query) => {
      const res = await request.post('/capi/ask/route', { data: { query } })
      expect(res.status(), `route ${query}`).toBe(200)
      return res.json()
    }
    expect((await route('Siemens AG')).route).toBe('lookup')
    expect((await route('How much did Portugal spend on hospital equipment in 2024?')).answers).toBe(true)
    expect((await route('good morning')).answers).toBe(false)
  })

  test("ASK-02: a visitor's answer is public at its own address and nobody's", async ({ browser, request }) => {
    const ctx = await signedOut(browser)
    const page = await ctx.newPage()
    const made = []
    try {
      await page.goto('/search')
      await page.getByTestId('search-input').fill(`E2E-SCENARIO: ask-anonymous how many contracts ${RUN}?`)
      await page.getByTestId('search-submit').click()
      const panel = page.getByTestId('ask-answer')
      await expect(panel).toBeVisible({ timeout: 20_000 })
      // The router may call it a lookup; the reader can still ask.
      if (await panel.getAttribute('data-state') === 'lookup') {
        await page.getByTestId('ask-instead').click()
      }
      await expect.poll(() => panel.getAttribute('data-state'), { timeout: 120_000 })
        .toMatch(/done|error|declined/)
      const body = page.getByTestId('ask-body')
      test.skip(!(await body.textContent()).includes('MOCK-'),
        'signed-out answers are not on the scripted model here (ask.anonModelId)')
      expect(await panel.getAttribute('data-state')).toBe('done')
      await expect(body).toContainText('MOCK-OK')
      await expect(page.getByTestId('ask-grounding')).toContainText(/[1-9]\d* of \d+/)
      await expect(page.getByTestId('ask-kept')).toContainText('public')
      await expect(page.getByTestId('ask-sign-in')).toBeVisible()

      const link = page.getByTestId('ask-open-answer')
      const path = await link.getAttribute('href')
      expect(path).toMatch(/^\/answers\/[0-9a-f-]{36}$/)
      await link.click()
      await expect(page.getByTestId('answer-visibility')).toHaveText('Public', { timeout: 20_000 })
      await expect(page.getByTestId('answer-note')).toContainText('belongs to no one')
      await expect(page.getByTestId('ask-body')).toContainText('MOCK-OK')
      await expect(page.getByTestId('answer-revise-panel')).toHaveCount(0)

      // Anyone can read it; an ordinary account cannot change it.
      const id = path.split('/').pop()
      made.push(id)
      const anon = await request.get(`/capi/answers/${id}`)
      expect(anon.status()).toBe(200)
      expect((await anon.json()).anonymous).toBe(true)
      const headers = { Authorization: `Bearer ${await bootstrapToken()}` }
      const revise = await request.post(`/capi/answers/${id}/revise`, { headers, data: { feedback: 'Change it.' } })
      expect(revise.status()).toBe(403)
      expect((await request.delete(`/capi/answers/${id}`, { headers })).status()).toBe(403)
    } finally {
      await ctx.close()
      await sweepVisitorAnswers(request, made)
    }
  })

  test('ASK-03: a signed-in answer is private, revised from feedback, published and made private again', async ({ request }) => {
    await asScripted(request, async (headers, made) => {
      const res = await request.post('/capi/ask/stream', {
        headers,
        data: { query: `E2E-SCENARIO: ask-research how many contracts ${RUN}?`, route: 'research' },
        timeout: 120_000,
      })
      expect(res.status()).toBe(200)
      const seen = events(await res.text())
      const by = byName(seen)
      const id = by.ask_answer?.answer_id
      expect(id, 'the answer is kept').toMatch(/^[0-9a-f-]{36}$/)
      made.push(id)
      expect(by.ask_answer.visibility).toBe('private')
      expect(seen.filter((e) => e.name === 'chunk').map((e) => e.data.text).join('')).toContain('MOCK-OK')
      expect(by.ask_grounding?.traced, 'the calculated figure traces').toBeGreaterThanOrEqual(1)
      expect(by.ask_done?.revision).toBe(1)
      expect(by.ask_done?.gaps?.[0]?.missing).toContain('Mock')

      const first = await (await request.get(`/capi/answers/${id}`, { headers })).json()
      expect(first.visibility).toBe('private')
      expect(first.can.publish).toBe(true)
      expect(first.current.charts[0].spec.chart).toBe('bar_h')
      // The scripted model says something before each tool, as real ones do:
      // only what follows the last tool call is the answer.
      expect(first.current.body_md).toContain('MOCK-OK')
      expect(first.current.body_md).not.toContain('MOCK-NARRATION')
      // Private: nobody else can even find it.
      const outsider = await request.get(`/capi/answers/${id}`)
      expect(outsider.status()).toBe(404)
      const mine = await (await request.get('/capi/answers/mine', { headers })).json()
      expect(mine.items.map((a) => a.id)).toContain(id)

      // A new version, from feedback that names its own script.
      const revised = await request.post(`/capi/answers/${id}/revise`, {
        headers, data: { feedback: `Recount, please. E2E-SCENARIO: ask-revise ${RUN}` }, timeout: 120_000 })
      expect(revised.status()).toBe(200)
      expect(byName(events(await revised.text())).ask_done?.revision).toBe(2)
      const second = await (await request.get(`/capi/answers/${id}`, { headers })).json()
      expect(second.current.body_md).toContain('MOCK-OK: revised')
      expect(second.current.charts.map((c) => c.name), 'the chart the new text places is kept')
        .toEqual(first.current.charts.map((c) => c.name))
      expect(second.revisions.map((r) => r.n)).toEqual([1, 2])
      expect(second.revisions[1].instruction).toContain('Recount')
      const old = await (await request.get(`/capi/answers/${id}?revision=1`, { headers })).json()
      expect(old.current.body_md).toContain('MOCK-OK: the answer is')

      const published = await request.post(`/capi/answers/${id}/publish`, { headers })
      expect(published.status()).toBe(200)
      expect((await published.json()).visibility).toBe('public')
      expect((await request.get(`/capi/answers/${id}`)).status()).toBe(200)
      const hidden = await request.post(`/capi/answers/${id}/unpublish`, { headers })
      expect((await hidden.json()).visibility).toBe('private')
      expect((await request.get(`/capi/answers/${id}`)).status()).toBe(404)
    })
  })

  test('ASK-04: a fact check records its verdict', async ({ request }) => {
    await asScripted(request, async (headers, made) => {
      const res = await request.post('/capi/ask/stream', {
        headers,
        data: { query: 'Is this correct?', quote: `E2E-SCENARIO: ask-check ${RUN} Mock claim.` },
        timeout: 120_000,
      })
      expect(res.status()).toBe(200)
      const seen = events(await res.text())
      const by = byName(seen)
      if (by.ask_answer?.answer_id) made.push(by.ask_answer.answer_id)
      expect(by.ask_route?.route).toBe('fact_check')
      expect((by.ask_verdicts?.claims || []).map((c) => c.verdict)).toEqual(['cant_check'])
      expect(seen.at(-1)?.name).toBe('done')
      const kept = await (await request.get(`/capi/answers/${by.ask_answer.answer_id}`, { headers })).json()
      expect(kept.current.verdicts.map((c) => c.verdict)).toEqual(['cant_check'])
    })
  })

  test("ASK-05: a visitor's question the check blocks gets no answer", async ({ request }) => {
    const res = await request.post('/capi/ask/stream', {
      data: { query: `E2E-MODERATE:block how many contracts ${RUN}?`, route: 'research' },
      timeout: 60_000,
    })
    test.skip(res.status() === 429, 'the visitor allowance is spent here')
    expect(res.status()).toBe(200)
    const by = byName(events(await res.text()))
    test.skip(!by.ask_refused && !by.ask_answer, 'no answered route here')
    expect(by.ask_refused?.reason, 'refused by the check').toBe('check')
    expect(by.ask_answer).toBeUndefined()
    expect(by.ask_done?.refused).toBe(true)
  })

  test('ASK-06: signed in, the question is listed under Answers and its page writes a new version', async ({ page, request }) => {
    await asScripted(request, async (headers, made) => {
      const question = `E2E-SCENARIO: ask-research how many contracts ${RUN} in the browser?`
      await page.goto('/search')
      await page.getByTestId('search-input').fill(question)
      await page.getByTestId('search-submit').click()
      const panel = page.getByTestId('ask-answer')
      await expect(panel).toBeVisible({ timeout: 20_000 })
      if (await panel.getAttribute('data-state') === 'lookup') await page.getByTestId('ask-instead').click()
      await expect.poll(() => panel.getAttribute('data-state'), { timeout: 120_000 }).toMatch(/done|error/)
      expect(await panel.getAttribute('data-state')).toBe('done')
      await expect(page.getByTestId('ask-body')).toContainText('MOCK-OK')
      await expect(page.getByTestId('ask-body')).not.toContainText('MOCK-NARRATION')
      await expect(page.getByTestId('ask-dismiss'), 'the results sit below: nothing to hide').toHaveCount(0)
      const path = await page.getByTestId('ask-open-answer').getAttribute('href')
      made.push(path.split('/').pop())
      await expect(page.getByTestId('ask-kept')).toContainText('only to you')

      // The rail lists it, and takes you to it.
      const item = page.getByTestId('answers-nav-item').filter({ hasText: `${RUN} in the browser` })
      await expect(item).toBeVisible({ timeout: 20_000 })
      await item.click()
      await expect(page).toHaveURL(new RegExp(`${path}$`))
      await expect(page.getByTestId('answer-visibility')).toHaveText('Private')
      await expect(page.getByTestId('ask-chart')).toBeVisible()

      await page.getByTestId('answer-feedback').fill(`Recount, please. E2E-SCENARIO: ask-revise ${RUN}`)
      await page.getByTestId('answer-revise').click()
      await expect(page.getByTestId('ask-body')).toContainText('MOCK-OK: revised', { timeout: 120_000 })
      await expect(page.locator('article')).toHaveAttribute('data-revision', '2')
      await expect(page.getByTestId('answer-history')).toContainText('Recount')
      await expect(page.getByTestId('answer-permalink')).toContainText(`${path}?revision=2`)
    })
  })

  test("ASK-07: an administrator removes, restores, revises and deletes a visitor's answer", async ({ request }) => {
    const token = adminToken()
    test.skip(!token, 'no administrator token in this run')
    const admin = { Authorization: `Bearer ${token}` }
    // The admin's own model choice, for its revision: the scripted one.
    const chose = await request.put('/capi/assist/models', { headers: admin, data: { model_id: 'mock-e2e' } })
    test.skip(chose.status() === 422, 'scripted model not enabled here (assistMockModel unset)')
    const made = []
    try {
      const open = await visitorAnswer(request, `E2E-SCENARIO: ask-anonymous admin check ${RUN}?`)
      test.skip(open.status === 429, 'the visitor allowance is spent here')
      expect(open.id, "a visitor's answer is kept").toBeTruthy()
      made.push(open.id)
      expect(open.visibility).toBe('public')

      const seen = await (await request.get(`/capi/answers/${open.id}`, { headers: admin })).json()
      expect(seen.can).toMatchObject({ revise: true, remove: true, delete: true, publish: false })

      const removed = await request.post(`/capi/answers/${open.id}/remove`,
        { headers: admin, data: { reason: `E2E ${RUN}` } })
      expect((await removed.json()).visibility).toBe('removed')
      expect((await request.get(`/capi/answers/${open.id}`)).status(), 'gone from public view').toBe(404)
      const restored = await request.post(`/capi/answers/${open.id}/restore`, { headers: admin })
      expect((await restored.json()).visibility).toBe('public')
      expect((await request.get(`/capi/answers/${open.id}`)).status()).toBe(200)

      const revised = await request.post(`/capi/answers/${open.id}/revise`, {
        headers: admin, data: { feedback: `Recount. E2E-SCENARIO: ask-revise ${RUN}` }, timeout: 120_000 })
      expect(revised.status()).toBe(200)
      expect(byName(events(await revised.text())).ask_done?.revision).toBe(2)
      const now = await (await request.get(`/capi/answers/${open.id}`)).json()
      expect(now.revisions.map((r) => r.requested_as)).toEqual(['asker', 'admin'])

      // A question the check holds: answered, listed nowhere, until let out.
      const held = await visitorAnswer(request, `E2E-MODERATE:review E2E-SCENARIO: ask-anonymous held ${RUN}?`)
      expect(held.id).toBeTruthy()
      made.push(held.id)
      expect(held.visibility).toBe('pending')
      const queue = await (await request.get('/capi/answers/held', { headers: admin })).json()
      expect(queue.items.map((a) => a.id)).toContain(held.id)
      const public1 = await (await request.get('/capi/answers/public?limit=100')).json()
      expect(public1.items.map((a) => a.id)).not.toContain(held.id)
      const approved = await request.post(`/capi/answers/${held.id}/restore`, { headers: admin })
      expect((await approved.json()).visibility).toBe('public')

      expect((await request.delete(`/capi/answers/${open.id}`, { headers: admin })).status()).toBe(204)
      expect((await request.get(`/capi/answers/${open.id}`, { headers: admin })).status()).toBe(404)
    } finally {
      await sweepVisitorAnswers(request, made)
      await request.put('/capi/assist/models', { headers: admin, data: { model_id: 'qwen3-1.7b' } }).catch(() => {})
    }
  })

  test("ASK-08: an administrator's answer page carries the moderation controls", async ({ browser, request }) => {
    const token = adminToken()
    test.skip(!token, 'no administrator token in this run')
    const open = await visitorAnswer(request, `E2E-SCENARIO: ask-anonymous admin page ${RUN}?`)
    test.skip(open.status === 429, 'the visitor allowance is spent here')
    expect(open.id).toBeTruthy()
    const ctx = await signedOut(browser)
    try {
      await ctx.addInitScript((t) => { globalThis.__FONTEM_BOOTSTRAP_TOKEN__ = t }, token)
      const page = await ctx.newPage()
      await page.goto(`/answers/${open.id}`)
      await expect(page.getByTestId('answer-visibility')).toHaveText('Public', { timeout: 20_000 })
      await expect(page.getByTestId('answer-revise-panel')).toBeVisible()
      await expect(page.getByTestId('answer-publish')).toHaveCount(0)
      await page.getByTestId('answer-remove-reason').fill(`E2E ${RUN}`)
      await page.getByTestId('answer-remove').click()
      await expect(page.getByTestId('answer-visibility')).toHaveText('Removed')
      await expect(page.getByTestId('answer-restore')).toBeVisible()
      await page.getByTestId('answer-delete').click()
      await page.getByTestId('answer-delete-confirm').click()
      await expect(page).toHaveURL(/\/answers\?deleted=1$/)
      await expect(page.getByTestId('answers-deleted')).toBeVisible()
    } finally {
      await ctx.close()
      await sweepVisitorAnswers(request, [open.id])
    }
  })

  test('ASK-09: selected text arriving at /ask', async ({ browser, page, request }) => {
    const claim = `E2E-SCENARIO: ask-anonymous ${RUN} Spain got the most.`
    const fragment = new URLSearchParams({ quote: claim, source: 'https://news.example/article', auto: '1' })
    const made = []

    const ctx = await signedOut(browser)
    const visitor = await ctx.newPage()
    try {
      await visitor.goto(`/ask#${fragment}`)
      // A visitor is never asked for: they see it would be public, and choose.
      await expect(visitor.getByTestId('ask-public-notice')).toContainText('public', { timeout: 20_000 })
      await expect(visitor.getByTestId('ask-answer')).toHaveCount(0)
      await expect(visitor.getByTestId('ask-quote')).toHaveValue(claim)
      await expect(visitor.getByTestId('ask-source')).toContainText('https://news.example/article')
      expect(new URL(visitor.url()).hash, 'the text leaves the address bar').toBe('')
      await visitor.getByTestId('ask-publicly').click()
      const panel = visitor.getByTestId('ask-answer')
      await expect.poll(() => panel.getAttribute('data-state'), { timeout: 120_000 }).toMatch(/done|error|declined/)
      const body = await visitor.getByTestId('ask-body').textContent().catch(() => '')
      test.skip(!body.includes('MOCK-'), 'signed-out answers are not on the scripted model here (ask.anonModelId)')
      const path = await visitor.getByTestId('ask-open-answer').getAttribute('href')
      made.push(path.split('/').pop())
      const kept = await (await request.get(`/capi/answers/${made[0]}`)).json()
      expect(kept.quote).toBe(claim)
      expect(kept.source_url).toBe('https://news.example/article')
    } finally {
      await ctx.close()
      await sweepVisitorAnswers(request, made)
    }

    // Signed in, the extension's "Is this correct?" asks at once, privately.
    await asScripted(request, async (headers, mine) => {
      const signedIn = new URLSearchParams({
        quote: `E2E-SCENARIO: ask-check ${RUN} Mock claim.`, source: 'https://news.example/article', auto: '1' })
      await page.goto(`/ask#${signedIn}`)
      const panel = page.getByTestId('ask-answer')
      await expect.poll(() => panel.getAttribute('data-state'), { timeout: 120_000 }).toMatch(/done|error/)
      expect(await panel.getAttribute('data-state')).toBe('done')
      expect(new URL(page.url()).hash).toBe('')
      await expect(page.getByTestId('ask-verdict-cant_check')).toBeVisible()
      await expect(page.getByTestId('ask-kept')).toContainText('only to you')
      mine.push((await page.getByTestId('ask-open-answer').getAttribute('href')).split('/').pop())
      expect((await request.get(`/capi/answers/${mine[0]}`, { headers })).status()).toBe(200)
    })
  })

  test('ASK-10: the phone share target is registered, and /ask stays out of indexes', async ({ request }) => {
    const manifest = await (await request.get('/manifest.json')).json()
    expect(manifest.share_target).toEqual({
      action: '/ask', method: 'GET', params: { title: 'title', text: 'text', url: 'url' } })
    const shared = await request.get('/ask?text=' + encodeURIComponent('A claim.'))
    expect(shared.status()).toBe(200)
    expect(shared.headers()['x-robots-tag']).toBe('noindex')
    expect((await request.get('/robots.txt').then((r) => r.text()))).toContain('Disallow: /ask')
  })
})
