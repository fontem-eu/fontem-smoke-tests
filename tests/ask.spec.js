/**
 * Ask Dargle — the search bar's questions, answered and kept as structured
 * answers at /answers/<id> (community-api src/ask, fontem-web AskAnswer,
 * AnswerView, AnswersNav).
 *
 *   ASK-01 — the router: a name stays a lookup, a question is answered, a
 *            greeting is neither. Routing runs no model.
 *   ASK-02 — a signed-out question: the answer streams above the results and is
 *            private to this browser. Nobody else, signed in or not, can open it.
 *            The visitor can make it public from its page, and take it back.
 *            (testing and staging answer visitors with mock-e2e; elsewhere this
 *            skips.)
 *   ASK-03 — a signed-in answer is private, with its chart; a new version
 *            from feedback keeps the chart and the first version stays
 *            readable; publishing makes it public, unpublishing private.
 *   ASK-04 — a fact check records what it checked: the claim and its summary.
 *   ASK-05 — a visitor's question the check blocks gets no answer.
 *   ASK-06 — signed in, in the browser: the question appears under Answers
 *            in the rail, and its page asks for and shows a new version.
 *   ASK-07 — an administrator can read, revise and delete a visitor's answer and
 *            find it in the list of what visitors asked. A signed-in user's private
 *            answer they can read but not act on (403), and it is listed nowhere;
 *            once its owner publishes it they can moderate it, and a question the
 *            check holds waits for them.
 *   ASK-08 — the same, in the browser: the tab of what visitors asked, and the
 *            moderation controls on an answer's page.
 *   ASK-09 — /ask, where the browser extension and the phone's share sheet send
 *            selected text: a visitor is told what asking means and that it stays
 *            private, and "Is this correct?" asks at once for anyone; the text
 *            leaves the address bar either way.
 *   ASK-10 — the share target: the manifest registers /ask, and the page is
 *            kept out of indexes.
 *   ASK-11 — a visitor's allowance: three windows, spent by questions and by new
 *            versions; a signed-in user has none.
 *   ASK-13 — the calculator's sandbox end to end: Python reads a look-up's file,
 *            and the run finds no network and no /proc.
 *   ASK-12 — signing in claims what the browser asked: it becomes the account's,
 *            and the administrators may still read it but no longer act on it.
 *
 * The administrator is the briefings fixture's identity, which the gate's
 * seed-briefings step makes an admin and whose token it hands over
 * (baseTest.js adminToken). Without one, ASK-07 and ASK-08 skip. Visitors'
 * answers the suite makes are deleted with their key, so they do not pile up in
 * the administrators' list.
 *
 * The scripted turns are picked by the marker "E2E-SCENARIO: <name>"
 * (community-api src/assistant/mock_llm.py: ask-research, ask-anonymous,
 * ask-check, ask-revise; the last marker in a message wins, so feedback can
 * name its own script). The question check is the scripted moderator:
 * "E2E-MODERATE:block" in a question blocks it. The shared account is left on
 * the scripted model -- no gate turn may run on a real one, which is hosted
 * and paid per turn -- and every signed-in answer is deleted, whatever the
 * assertions did.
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
  const chose = await request.put('/capi/assist/models', { headers, data: { model_id: 'mock-e2e' } })
  test.skip(chose.status() === 422, 'scripted model not enabled here (assistMockModel unset)')
  expect(chose.ok(), `could not select the scripted model: ${chose.status()}`).toBeTruthy()
  const made = []
  try {
    await body(headers, made)
  } finally {
    for (const id of made) {
      await request.delete(`/capi/answers/${id}`, { headers }).catch(() => {})
    }
  }
}

/** A visitor's key, as a browser would make one: what makes an answer theirs. */
const visitorKey = (name) => ({ 'X-Visitor-Key': `e2e-${name}-${RUN}-0123456789abcdef` })
const VISITOR = visitorKey('visitor')

/** Delete a visitor's answers with their key. */
async function sweepVisitorAnswers(request, ids, headers = VISITOR) {
  for (const id of ids) {
    await request.delete(`/capi/answers/${id}`, { headers }).catch(() => {})
  }
}

/** A visitor's answer made over the API, on the scripted visitor model. */
async function visitorAnswer(request, question, headers = VISITOR) {
  const res = await request.post('/capi/ask/stream', {
    headers, data: { query: question, route: 'research' }, timeout: 120_000 })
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

  test('ASK-00: no hosted model is offered but DeepSeek', async ({ request }) => {
    // Invariants, not a list: what is on offer depends on the environment's
    // keys and on which local models it still runs, and the list may shrink
    // to DeepSeek alone, or to nothing hosted where there is no key.
    const token = await bootstrapToken()
    test.skip(!token, 'needs the signed-in account')
    const res = await request.get('/capi/assist/models', { headers: { Authorization: `Bearer ${token}` } })
    expect(res.status()).toBe(200)
    const { models, selected } = await res.json()
    const ids = models.map((m) => m.id)
    // Anything else hosted is off the list, whatever the environment's keys.
    expect(models.filter((m) => m.hosted).map((m) => m.id).filter((id) => id !== 'deepseek-v4.1-flash')).toEqual([])
    // What the account runs is something the picker can show, or the scripted model.
    expect([...ids, 'mock-e2e']).toContain(selected)
  })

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

  test("ASK-02: a visitor's answer is private to their browser, and theirs to publish", async ({ browser, request }) => {
    const ctx = await signedOut(browser)
    const page = await ctx.newPage()
    let id = null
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
      await expect(page.getByTestId('answer-visibility')).toHaveText('Private')
      await expect(page.getByTestId('answer-note')).toContainText("Dargle's administrators")
      await expect(page.getByTestId('ask-sign-in')).toBeVisible()
      await expect(page.getByTestId('ask-allowance')).toContainText('free questions left')

      const link = page.getByTestId('ask-open-answer')
      const path = await link.getAttribute('href')
      expect(path).toMatch(/^\/answers\/[0-9a-f-]{36}$/)
      id = path.split('/').pop()

      // Nobody else can open it: not a stranger, not an ordinary account.
      expect((await request.get(`/capi/answers/${id}`)).status()).toBe(404)
      const account = { Authorization: `Bearer ${await bootstrapToken()}` }
      expect((await request.get(`/capi/answers/${id}`, { headers: account })).status()).toBe(404)
      expect((await request.delete(`/capi/answers/${id}`, { headers: account })).status()).toBe(404)

      // In its browser it is theirs, across pages.
      await link.click()
      await expect(page.getByTestId('answer-visibility')).toHaveText('Private', { timeout: 20_000 })
      await expect(page.getByTestId('ask-body')).toContainText('MOCK-OK')
      await expect(page.getByTestId('answer-revise-panel')).toBeVisible()
      const item = page.getByTestId('answers-nav-item').filter({ hasText: `how many contracts ${RUN}` })
      await expect(item, 'the rail lists a visitor\'s questions too').toBeVisible({ timeout: 20_000 })

      // Going public asks first, then anyone can read it; and it can be taken back.
      await page.getByTestId('answer-publish').click()
      await expect(page.getByTestId('answer-publish-dialog')).toContainText('search engines')
      expect((await request.get(`/capi/answers/${id}`)).status(), 'not until confirmed').toBe(404)
      await page.getByTestId('answer-publish-confirm').click()
      await expect(page.getByTestId('answer-visibility')).toHaveText('Public', { timeout: 30_000 })
      await expect(page.getByTestId('answer-copy-link')).toBeVisible()
      await expect(item.getByTestId('answers-nav-public')).toBeVisible()
      const open = await request.get(`/capi/answers/${id}`)
      expect(open.status()).toBe(200)
      expect((await open.json()).anonymous).toBe(true)
      await page.getByTestId('answer-unpublish').click()
      await expect(page.getByTestId('answer-visibility')).toHaveText('Private', { timeout: 30_000 })
      expect((await request.get(`/capi/answers/${id}`)).status()).toBe(404)

      await page.getByTestId('answer-delete').click()
      await page.getByTestId('answer-delete-confirm').click()
      await expect(page).toHaveURL(/\/answers\?deleted=1$/)
      id = null
    } finally {
      await ctx.close()
      if (id) {
        const token = adminToken()
        if (token) await request.delete(`/capi/answers/${id}`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => {})
      }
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

      // Another version: the request before it reaches the model too, through the
      // real API and database. The scripted model says whether it could see it.
      const again = await request.post(`/capi/answers/${id}/revise`, {
        headers, data: { feedback: `Shorter now. E2E-SCENARIO: ask-revise-again ${RUN}` }, timeout: 120_000 })
      expect(again.status()).toBe(200)
      const third = await (await request.get(`/capi/answers/${id}`, { headers })).json()
      expect(third.current.body_md, 'the earlier request is in the message').toContain('the earlier request in view')
      expect(third.current.charts.map((c) => c.name)).toEqual(first.current.charts.map((c) => c.name))
      expect(third.revisions.map((r) => r.n)).toEqual([1, 2, 3])

      const published = await request.post(`/capi/answers/${id}/publish`, { headers })
      expect(published.status()).toBe(200)
      expect((await published.json()).visibility).toBe('public')
      expect((await request.get(`/capi/answers/${id}`)).status()).toBe(200)
      const hidden = await request.post(`/capi/answers/${id}/unpublish`, { headers })
      expect((await hidden.json()).visibility).toBe('private')
      expect((await request.get(`/capi/answers/${id}`)).status()).toBe(404)
    })
  })

  test('ASK-04: a fact check records the claim it checked, with a summary', async ({ request }) => {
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
      // The claim and its summary, not a verdict label: claims are to stop
      // carrying one, and these two are what stays.
      const claims = by.ask_verdicts?.claims || []
      expect(claims.map((c) => c.claim)).toEqual(['Mock claim'])
      expect(claims[0].summary).toContain('Mock')
      expect(seen.at(-1)?.name).toBe('done')
      const kept = await (await request.get(`/capi/answers/${by.ask_answer.answer_id}`, { headers })).json()
      expect(kept.current.verdicts.map((c) => c.claim)).toEqual(['Mock claim'])
      expect(kept.current.verdicts[0].summary).toContain('Mock')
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
      await expect(page.getByTestId('answer-note')).toContainText('Only you')

      // It can go public from right here, and comes back the same way.
      await page.getByTestId('answer-publish').click()
      await page.getByTestId('answer-publish-confirm').click()
      await expect(page.getByTestId('answer-visibility')).toHaveText('Public', { timeout: 30_000 })
      await page.getByTestId('answer-unpublish').click()
      await expect(page.getByTestId('answer-visibility')).toHaveText('Private', { timeout: 30_000 })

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

  test("ASK-07: an administrator acts on visitors' answers, and on a user's only once published", async ({ request }) => {
    const token = adminToken()
    test.skip(!token, 'no administrator token in this run')
    const admin = { Authorization: `Bearer ${token}` }
    // The admin's own model choice, for its revision: the scripted one, and
    // left there, like the shared account's.
    const chose = await request.put('/capi/assist/models', { headers: admin, data: { model_id: 'mock-e2e' } })
    test.skip(chose.status() === 422, 'scripted model not enabled here (assistMockModel unset)')
    expect(chose.ok(), `could not select the scripted model: ${chose.status()}`).toBeTruthy()
    const made = []
    try {
      // A visitor's answer: private, and theirs, but the administrators can see it.
      const open = await visitorAnswer(request, `E2E-SCENARIO: ask-anonymous admin check ${RUN}?`)
      test.skip(open.status === 429, 'the visitor allowance is spent here')
      expect(open.id, "a visitor's answer is kept").toBeTruthy()
      made.push(open.id)
      expect(open.visibility).toBe('private')

      const listed = await (await request.get('/capi/answers/anonymous?limit=100', { headers: admin })).json()
      expect(listed.items.map((a) => a.id)).toContain(open.id)
      const seen = await (await request.get(`/capi/answers/${open.id}`, { headers: admin })).json()
      expect(seen.can).toMatchObject({ revise: true, delete: true, publish: false, remove: false })

      const revised = await request.post(`/capi/answers/${open.id}/revise`, {
        headers: admin, data: { feedback: `Recount. E2E-SCENARIO: ask-revise ${RUN}` }, timeout: 120_000 })
      expect(revised.status()).toBe(200)
      expect(byName(events(await revised.text())).ask_done?.revision).toBe(2)
      const now = await (await request.get(`/capi/answers/${open.id}`, { headers: admin })).json()
      expect(now.revisions.map((r) => r.requested_as)).toEqual(['asker', 'admin'])

      expect((await request.delete(`/capi/answers/${open.id}`, { headers: admin })).status()).toBe(204)
      expect((await request.get(`/capi/answers/${open.id}`, { headers: admin })).status()).toBe(404)

      // A signed-in user's private answer: the administrators read it, and only read it.
      await asScripted(request, async (headers, mine) => {
        const res = await request.post('/capi/ask/stream', {
          headers, data: { query: `E2E-SCENARIO: ask-research private ${RUN}?`, route: 'research' }, timeout: 120_000 })
        const id = byName(events(await res.text())).ask_answer?.answer_id
        expect(id).toBeTruthy()
        mine.push(id)
        const url = `/capi/answers/${id}`
        const read = await request.get(url, { headers: admin })
        expect(read.status(), 'an administrator reads it').toBe(200)
        expect((await read.json()).can, 'and may do nothing with it').toEqual({
          revise: false, publish: false, unpublish: false, remove: false, restore: false, delete: false })
        expect((await request.delete(url, { headers: admin })).status(), 'nor delete it').toBe(403)
        expect((await request.post(`${url}/remove`, { headers: admin, data: { reason: 'x' } })).status(), 'nor remove it').toBe(403)
        expect((await request.post(`${url}/publish`, { headers: admin })).status(), 'nor publish it').toBe(403)
        expect((await request.post(`${url}/revise`, { headers: admin, data: { feedback: 'Recount it.' } })).status(), 'nor revise it').toBe(403)
        for (const list of ['anonymous', 'held', 'public', 'mine']) {
          const items = (await (await request.get(`/capi/answers/${list}?limit=100`, { headers: admin })).json()).items
          expect(items.map((a) => a.id), `nor find it in ${list}`).not.toContain(id)
        }

        // Its owner publishes it: now it can be moderated.
        expect((await (await request.post(`${url}/publish`, { headers })).json()).visibility).toBe('public')
        expect((await request.get(url, { headers: admin })).status()).toBe(200)
        const removed = await request.post(`${url}/remove`, { headers: admin, data: { reason: `E2E ${RUN}` } })
        expect((await removed.json()).visibility).toBe('removed')
        expect((await request.get(url)).status(), 'gone from public view').toBe(404)
        const restored = await request.post(`${url}/restore`, { headers: admin })
        expect((await restored.json()).visibility).toBe('public')
        expect((await request.get(url)).status()).toBe(200)

        // Its owner takes it back: readable to the administrators, theirs to act on no more.
        expect((await (await request.post(`${url}/unpublish`, { headers })).json()).visibility).toBe('private')
        const back = await (await request.get(url, { headers: admin })).json()
        expect(back.can).toMatchObject({ remove: false, restore: false, delete: false })

        // A question the check holds waits for them, listed nowhere public.
        const res2 = await request.post('/capi/ask/stream', {
          headers, data: { query: `E2E-MODERATE:review E2E-SCENARIO: ask-research held ${RUN}?`, route: 'research' }, timeout: 120_000 })
        const heldId = byName(events(await res2.text())).ask_answer?.answer_id
        expect(heldId).toBeTruthy()
        mine.push(heldId)
        const put = await request.post(`/capi/answers/${heldId}/publish`, { headers })
        expect((await put.json()).visibility).toBe('pending')
        const queue = await (await request.get('/capi/answers/held?limit=100', { headers: admin })).json()
        expect(queue.items.map((a) => a.id)).toContain(heldId)
        const pub = await (await request.get('/capi/answers/public?limit=100')).json()
        expect(pub.items.map((a) => a.id)).not.toContain(heldId)
        const approved = await request.post(`/capi/answers/${heldId}/restore`, { headers: admin })
        expect((await approved.json()).visibility).toBe('public')
      })
    } finally {
      await sweepVisitorAnswers(request, made)
    }
  })

  test("ASK-08: an administrator's answers page and the moderation controls", async ({ browser, request }) => {
    const token = adminToken()
    test.skip(!token, 'no administrator token in this run')
    const question = `E2E-SCENARIO: ask-anonymous admin page ${RUN}?`
    const open = await visitorAnswer(request, question)
    test.skip(open.status === 429, 'the visitor allowance is spent here')
    expect(open.id).toBeTruthy()
    const ctx = await signedOut(browser)
    try {
      // An administrator's browser as it comes back from a refresh. A bootstrap
      // token alone does not say who it is, and the tabs are drawn from who it
      // is. Only the page reads this `user`: the API goes by the token.
      await ctx.route('**/capi/auth/refresh', (route) => route.fulfill({
        json: { access_token: token, token_type: 'bearer', user: { name: 'e2e', trust_level: 'admin' } },
      }))
      const page = await ctx.newPage()

      // What visitors asked has a tab of its own.
      await page.goto('/answers?tab=anonymous')
      await expect(page.getByTestId('answers-tab-anonymous')).toBeVisible({ timeout: 20_000 })
      const row = page.getByTestId('answers-item').filter({ hasText: question })
      await expect(row).toBeVisible({ timeout: 20_000 })
      await expect(row).toContainText('Private')
      await row.getByRole('link').click()

      await expect(page.getByTestId('answer-visibility')).toHaveText('Private', { timeout: 20_000 })
      await expect(page.getByTestId('answer-note')).toContainText('without an account')
      await expect(page.getByTestId('answer-revise-panel')).toBeVisible()
      await expect(page.getByTestId('answer-publish'), 'it is not theirs to publish').toHaveCount(0)
      await expect(page.getByTestId('answer-remove'), 'nothing public to remove').toHaveCount(0)

      // Its visitor publishes it: now it can be taken down.
      const published = await request.post(`/capi/answers/${open.id}/publish`, { headers: VISITOR })
      expect((await published.json()).visibility).toBe('public')
      await page.reload()
      await expect(page.getByTestId('answer-visibility')).toHaveText('Public', { timeout: 20_000 })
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
    const source = 'https://news.example/article'
    const made = []

    const ctx = await signedOut(browser)
    const visitor = await ctx.newPage()
    let keyHeader = null
    try {
      // "Ask about this" waits: a visitor sees what asking means, and asks.
      await visitor.goto(`/ask#${new URLSearchParams({ quote: claim, source })}`)
      await expect(visitor.getByTestId('ask-visitor-notice')).toContainText('private', { timeout: 20_000 })
      await expect(visitor.getByTestId('ask-answer')).toHaveCount(0)
      await expect(visitor.getByTestId('ask-quote')).toHaveValue(claim)
      await expect(visitor.getByTestId('ask-source')).toContainText(source)
      expect(new URL(visitor.url()).hash, 'the text leaves the address bar').toBe('')
      await visitor.getByTestId('ask-submit').click()
      const panel = visitor.getByTestId('ask-answer')
      await expect.poll(() => panel.getAttribute('data-state'), { timeout: 120_000 }).toMatch(/done|error|declined/)
      const body = await visitor.getByTestId('ask-body').textContent().catch(() => '')
      test.skip(!body.includes('MOCK-'), 'signed-out answers are not on the scripted model here (ask.anonModelId)')
      const key = await visitor.evaluate(() => localStorage.getItem('dargle-visitor-key'))
      expect(key, 'the browser keeps a key').toBeTruthy()
      keyHeader = { 'X-Visitor-Key': key }
      const path = await visitor.getByTestId('ask-open-answer').getAttribute('href')
      made.push(path.split('/').pop())
      const kept = await (await request.get(`/capi/answers/${made[0]}`, { headers: keyHeader })).json()
      expect(kept.quote).toBe(claim)
      expect(kept.source_url).toBe(source)
      expect(kept.visibility).toBe('private')

      // "Is this correct?" asks at once, for a visitor too: it stays private.
      // In a new tab, as the extension opens it: going to the same page by its
      // fragment alone would not load anything.
      const tab = await ctx.newPage()
      await tab.goto(`/ask#${new URLSearchParams({ quote: claim, source, auto: '1' })}`)
      const again = tab.getByTestId('ask-answer')
      await expect.poll(() => again.getAttribute('data-state'), { timeout: 120_000 }).toMatch(/done|error/)
      expect(new URL(tab.url()).hash).toBe('')
      await expect(tab.getByTestId('answer-visibility')).toHaveText('Private')
      made.push((await tab.getByTestId('ask-open-answer').getAttribute('href')).split('/').pop())
    } finally {
      await ctx.close()
      if (keyHeader) await sweepVisitorAnswers(request, made, keyHeader)
    }

    // Signed in, the same, and nothing to explain.
    await asScripted(request, async (headers, mine) => {
      const signedIn = new URLSearchParams({
        quote: `E2E-SCENARIO: ask-check ${RUN} Mock claim.`, source, auto: '1' })
      await page.goto(`/ask#${signedIn}`)
      const panel = page.getByTestId('ask-answer')
      await expect.poll(() => panel.getAttribute('data-state'), { timeout: 120_000 }).toMatch(/done|error/)
      expect(await panel.getAttribute('data-state')).toBe('done')
      expect(new URL(page.url()).hash).toBe('')
      await expect(page.getByTestId('ask-verdicts')).toContainText('Mock claim')
      await expect(page.getByTestId('answer-note')).toContainText('Only you')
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

  test("ASK-11: a visitor's allowance has three windows, and a new version spends it", async ({ request }) => {
    const left = async () => (await (await request.get('/capi/ask/allowance')).json())
    const before = await left()
    expect(before.signed_in).toBe(false)
    expect(before.windows.map((w) => w.window)).toEqual(['day', 'week', 'month'])
    // 3, 10 and 20, times whatever this environment multiplies every limit by.
    const [day, week, month] = before.windows.map((w) => w.limit)
    expect([week / day, month / day].map((n) => Math.round(n * 3))).toEqual([10, 20])

    const key = visitorKey('allowance')
    const made = []
    try {
      const asked = await visitorAnswer(request, `E2E-SCENARIO: ask-anonymous allowance ${RUN}?`, key)
      test.skip(asked.status === 429, 'the visitor allowance is spent here')
      expect(asked.id).toBeTruthy()
      made.push(asked.id)
      const afterQuestion = await left()
      expect(afterQuestion.windows[0].remaining, 'a question spends one').toBeLessThan(before.windows[0].remaining)

      const revised = await request.post(`/capi/answers/${asked.id}/revise`, {
        headers: key, data: { feedback: `Recount, please. E2E-SCENARIO: ask-revise ${RUN}` }, timeout: 120_000 })
      expect(revised.status(), 'a visitor can revise their own').toBe(200)
      await revised.text()
      const afterRevision = await left()
      expect(afterRevision.windows[0].remaining, 'a new version spends one too')
        .toBeLessThan(afterQuestion.windows[0].remaining)

      // A signed-in user has no quota at all.
      const headers = { Authorization: `Bearer ${await bootstrapToken()}` }
      const signedIn = await (await request.get('/capi/ask/allowance', { headers })).json()
      expect(signedIn).toEqual({ signed_in: true, unlimited: true })
    } finally {
      await sweepVisitorAnswers(request, made, key)
    }
  })

  test('ASK-12: signing in claims what the browser asked', async ({ request }) => {
    const key = visitorKey('claim')
    const asked = await visitorAnswer(request, `E2E-SCENARIO: ask-anonymous claim ${RUN}?`, key)
    test.skip(asked.status === 429, 'the visitor allowance is spent here')
    expect(asked.id).toBeTruthy()
    const url = `/capi/answers/${asked.id}`
    const mineOf = async (headers) => (await (await request.get('/capi/answers/mine?limit=100', { headers })).json()).items.map((a) => a.id)
    expect(await mineOf(key)).toContain(asked.id)

    const headers = { Authorization: `Bearer ${await bootstrapToken()}` }
    try {
      const claimed = await request.post('/capi/answers/claim', { headers: { ...headers, ...key } })
      expect((await claimed.json()).claimed).toBe(1)
      expect(await mineOf(headers), "it is the account's now").toContain(asked.id)
      expect((await request.get(url, { headers: key })).status(), 'the key no longer opens it').toBe(404)
      const token = adminToken()
      if (token) {
        const read = await request.get(url, { headers: { Authorization: `Bearer ${token}` } })
        expect(read.status(), "a user's private answer: the administrators read it").toBe(200)
        expect((await read.json()).can.delete, 'but it is no longer theirs to delete').toBe(false)
      }
    } finally {
      await request.delete(url, { headers }).catch(() => {})
    }
  })

  test("ASK-13: the calculator runs Python on a look-up's file, and the door is locked", async ({ request }) => {
    const asked = await visitorAnswer(request, `E2E-SCENARIO: ask-sandbox ${RUN}?`)
    test.skip(asked.status === 429, 'the visitor allowance is spent here')
    expect(asked.id).toBeTruthy()
    try {
      const body = asked.by.ask_done?.body || ''
      test.skip(!body.includes('MOCK-'), 'signed-out answers are not on the scripted model here (ask.anonModelId)')
      // pandas read the look-up's file (3 rows); the run itself tried the
      // network and /proc and reports what happened (mock_llm _SANDBOX_PROBE).
      expect(body).toContain('3 network-refused files-refused')
    } finally {
      await sweepVisitorAnswers(request, [asked.id])
    }
  })

  // The refusal is the server's, mocked here: testing and staging answer with the
  // scripted model, which costs nothing, so no account there reaches the real cap.
  test("ASK-14: at today's spending cap the page says when, and doesn't offer signing in", async ({ page }) => {
    const resetAt = Math.floor(Date.now() / 1000) + 3600
    await page.route('**/capi/ask/stream*', (route) => route.fulfill({
      status: 429,
      contentType: 'application/json',
      body: JSON.stringify({ detail: {
        reason: 'spend_cap', message: "You have reached today's limit.", reset_at: resetAt } }),
    }))
    await page.goto(`/ask#${new URLSearchParams({ quote: `A claim ${RUN}.`, auto: '1' })}`)
    const refused = page.getByTestId('ask-refused')
    await expect(refused).toContainText("today's limit")
    await expect(refused.locator('a')).toHaveCount(0)
  })
})
