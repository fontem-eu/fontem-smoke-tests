/**
 * Ask Dargle — the search bar's questions, answered (community-api /ask,
 * fontem-web AskAnswer).
 *
 *   ASK-01 — the router: a name stays a lookup, a question is answered, a
 *            greeting is neither. Routing runs no model.
 *   ASK-02 — a signed-out question on the results page: the panel streams
 *            the scripted answer, says how many figures traced to the data,
 *            and offers sign-in. (testing and staging set ask.anonModelId to
 *            mock-e2e; elsewhere this skips.)
 *   ASK-03 — a signed-in question: the answer makes a Studio chart and comes
 *            back as a private draft data story with the chart embedded.
 *   ASK-04 — a fact check records its verdict.
 *
 * The scripted turns are picked by the marker "E2E-SCENARIO: <name>" in the
 * question (community-api src/assistant/mock_llm.py: ask-research,
 * ask-anonymous, ask-check). The shared account is put back on the default
 * model, and whatever was created is deleted, whatever the assertions did.
 */
import { test, expect, bootstrapToken } from './baseTest.js'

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

async function asScripted(request, body) {
  const token = await bootstrapToken()
  const headers = { Authorization: `Bearer ${token}` }
  const pick = (id) => request.put('/capi/assist/models', { headers, data: { model_id: id } })
  const chose = await pick('mock-e2e')
  test.skip(chose.status() === 422, 'scripted model not enabled here (assistMockModel unset)')
  expect(chose.ok(), `could not select the scripted model: ${chose.status()}`).toBeTruthy()
  try {
    await body(headers)
  } finally {
    await pick('qwen3-1.7b')
  }
}

test.describe('Ask Dargle', () => {
  test.setTimeout(150_000)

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

  test('ASK-02: a signed-out question is answered above the results', async ({ browser }) => {
    const proxy = process.env.PLAYWRIGHT_PROXY ? { proxy: { server: process.env.PLAYWRIGHT_PROXY } } : {}
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true, ...proxy, storageState: { cookies: [], origins: [] },
    })
    const page = await ctx.newPage()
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
        .toMatch(/done|error/)
      const body = page.getByTestId('ask-body')
      test.skip(!(await body.textContent()).includes('MOCK-'),
        'signed-out answers are not on the scripted model here (ask.anonModelId)')
      expect(await panel.getAttribute('data-state')).toBe('done')
      await expect(body).toContainText('MOCK-OK')
      // At least one of the scripted figures traced to the data.
      await expect(page.getByTestId('ask-grounding')).toContainText(/[1-9]\d* of \d+/)
      await expect(page.getByTestId('ask-sign-in')).toBeVisible()
      // Nothing to save for a visitor; no story was written.
      await expect(page.getByTestId('ask-save-story')).toHaveCount(0)
    } finally {
      await ctx.close()
    }
  })

  test('ASK-03: a signed-in answer with a chart becomes a private draft story', async ({ request }) => {
    await asScripted(request, async (headers) => {
      const res = await request.post('/capi/ask/stream', {
        headers,
        data: { query: `E2E-SCENARIO: ask-research how many contracts ${RUN}?`, route: 'research' },
        timeout: 120_000,
      })
      expect(res.status()).toBe(200)
      const seen = events(await res.text())
      const by = Object.fromEntries(seen.map((e) => [e.name, e.data]))
      expect(by.ask_started?.conversation_key, 'a signed-in answer is a conversation').toMatch(/^ask:/)
      expect(seen.filter((e) => e.name === 'chunk').map((e) => e.data.text).join('')).toContain('MOCK-OK')
      expect(by.ask_grounding?.traced, 'the calculated figure traces').toBeGreaterThanOrEqual(1)
      expect(by.ask_done?.gaps?.[0]?.missing).toContain('Mock')
      const storyId = by.ask_story?.story_id
      expect(storyId, 'a chart makes the answer a story').toBeTruthy()
      const projects = []
      try {
        const story = await (await request.get(`/capi/data-stories/${storyId}`, { headers })).json()
        expect(story.visibility).toBe('private')
        const blocks = story.content_doc?.tiptap?.content || []
        const chart = blocks.find((b) => b.type === 'widget')
        expect(chart?.attrs?.widget_type).toBe('pipeline')
        expect(chart?.attrs?.ui_params?.chart).toBe('bar_h')
        // The answer is the asker's: someone else cannot read it.
        const anon = await request.get(`/capi/ask/${by.ask_route.ask_id}`, {
          headers: { Authorization: 'Bearer nobody' } })
        expect([401, 404]).toContain(anon.status())
        for (const e of seen) {
          if (e.name === 'tool_result' && e.data.tool === 'mcp__gmr__studio_create_project') {
            try { projects.push(JSON.parse(e.data.result).id) } catch { /* not created */ }
          }
        }
      } finally {
        await request.delete(`/capi/data-stories/${storyId}`, { headers }).catch(() => {})
        for (const pid of projects) {
          await request.delete(`/capi/studio/projects/${pid}`, { headers }).catch(() => {})
        }
      }
    })
  })

  test('ASK-04: a fact check records its verdict', async ({ request }) => {
    await asScripted(request, async (headers) => {
      const res = await request.post('/capi/ask/stream', {
        headers,
        data: { query: 'Is this correct?', quote: `E2E-SCENARIO: ask-check ${RUN} Mock claim.` },
        timeout: 120_000,
      })
      expect(res.status()).toBe(200)
      const seen = events(await res.text())
      const route = seen.find((e) => e.name === 'ask_route')?.data
      expect(route?.route).toBe('fact_check')
      const verdicts = seen.find((e) => e.name === 'ask_verdicts')?.data?.claims || []
      expect(verdicts.map((c) => c.verdict)).toEqual(['cant_check'])
      expect(seen.at(-1)?.name).toBe('done')
    })
  })
})
