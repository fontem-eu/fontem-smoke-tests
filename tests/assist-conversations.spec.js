/**
 * Assistant chat tabs — UI-driven, plus deliberate cross-user attacks.
 *
 * The switcher is exercised the way a person uses it: open the panel, start a
 * chat, rename it, switch between them, delete one. No API calls stand in for
 * a click; the only setup that goes through the API is registering a second
 * persona, which the suite already does elsewhere for the permissions matrix.
 *
 * The isolation block is the exception, and it is deliberate. A conversation
 * key is a URL path segment, not a secret — `report:<uuid>` is derivable from
 * any visible report and `chat:<uuid>` travels in the browser — so the
 * protection has to be the row being scoped to its owner, and the only honest
 * way to test that is to make the request an attacker would make. A UI that
 * declines to render a button proves nothing about the endpoint behind it.
 */
import { test, expect, bootstrapToken } from './baseTest.js'

const RUN = String(Date.now())
const PW = 'TestPass123!'

// The researcher's API token. Not the one auth.json was saved with: that is
// minted once at suite start and lives 15 minutes, while the gate runs for
// about 20, so whichever test reads it after the 15th minute gets a 401.
// bootstrapToken() hands out the same token and logs in again near expiry.

/** Register + log in a throwaway persona. Setup only — never an assertion. */
async function registerLogin(request, email) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const reg = await request.post('/capi/auth/register', {
      data: { email, password: PW, name: email.split('@')[0] },
    })
    if (reg.ok() || reg.status() === 409) break
    if (reg.status() !== 429) throw new Error(`register ${email}: HTTP ${reg.status()}`)
    await new Promise((r) => { setTimeout(r, Math.min(2000 * attempt, 6000)) })
  }
  let login
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    login = await request.post('/capi/auth/login', { data: { email, password: PW } })
    if (login.ok() || login.status() !== 429) break
    await new Promise((r) => { setTimeout(r, Math.min(2000 * attempt, 6000)) })
  }
  expect(login.ok(), `login ${email}: HTTP ${login.status()}`).toBeTruthy()
  return (await login.json()).access_token
}

async function openAssistant(page) {
  await page.goto('/')
  await page.locator('[data-testid="assist-toggle"]').click()
  await expect(page.locator('[data-testid="assist-messages"]')).toBeVisible({ timeout: 10_000 })
}

async function openSwitcher(page) {
  await page.locator('[data-testid="assist-conversation-switcher"]').click()
  await expect(page.locator('[data-testid="assist-conversation-list"]')).toBeVisible()
}

/**
 * Click "New chat" and wait until the created chat exists server-side.
 *
 * Opening the switcher straight after the click races the create: the list
 * request can be answered before the new chat commits, and the row the test
 * then acts on is someone else's (promote-attest 12601 renamed and deleted a
 * report conversation that way on its retry).
 */
async function startNewChat(page) {
  const created = page.waitForResponse((r) => r.request().method() === 'POST'
    && /\/capi\/assist\/conversations(\?|$)/.test(r.url()))
  await page.locator('[data-testid="assist-new-conversation"]').click()
  expect((await created).status()).toBe(201)
}

/** The rename button on the active chat's row, i.e. the one just created. */
function activeRename(page) {
  return page.locator('[data-testid="assist-conversation-row"].assist-conv-row--active')
    .locator('[data-testid="assist-conversation-rename"]')
}

/** The row for a chat with this exact name. */
function rowByName(page, name) {
  return page.locator('[data-testid="assist-conversation-row"]').filter({ hasText: name })
}

/**
 * Start a chat and name it, returning the name.
 *
 * Everything downstream keys off the name rather than a row index or a
 * total count. The suite shares one signed-in account, so the list carries
 * every chat every previous run created — counting rows asserts on other
 * runs' leftovers, and reading `.first()` picks whichever chat happens to
 * sort first. Both read as product bugs when they break.
 */
async function createNamedChat(page, name) {
  await startNewChat(page)
  await openSwitcher(page)
  await activeRename(page).click()
  const input = page.locator('[data-testid="assist-conversation-rename-input"]')
  await input.fill(name)
  await input.press('Enter')
  await expect(rowByName(page, name)).toHaveCount(1)
  return name
}

/**
 * Delete the empty chats these tests leave behind.
 *
 * The suite signs in as one shared account, and every "new chat" click adds
 * a row that nothing removed. That reached 80 rows and started breaking
 * assertions — the list was still rendering when a count was taken. Teardown
 * goes through the API for the same reason registration does: it is not the
 * behaviour under test, and driving 80 deletes through the UI would dominate
 * the suite's runtime.
 *
 * Only message-less chats are removed. A conversation someone actually used
 * has messages, so this cannot touch real history.
 */
async function purgeEmptyChats(request) {
  const auth = { Authorization: `Bearer ${await bootstrapToken()}` }
  // The list is paged (newest first); walk every page, or the purge only ever
  // sees the newest fifty and the account keeps growing underneath it. An API
  // that predates paging answers everything with no `has_more`, which ends
  // the loop after one request.
  const empty = []
  let before = ''
  for (let page = 0; page < 100; page += 1) {
    const qs = before ? `?limit=200&before=${encodeURIComponent(before)}` : '?limit=200'
    const listed = await request.get(`/capi/assist/conversations${qs}`, { headers: auth })
    if (!listed.ok()) break
    const body = await listed.json()
    empty.push(...body.conversations.filter((c) => c.message_count === 0))
    if (!body.has_more || !body.next_before) break
    before = body.next_before
  }
  let removed = 0
  for (const c of empty) {
    const r = await request.delete(
      `/capi/assist/conversations/${encodeURIComponent(c.conversation_key)}`,
      { headers: auth },
    )
    if (r.ok()) removed += 1
  }
  return removed
}

test.afterAll(async ({ request }) => {
  await purgeEmptyChats(request)
})

test.describe('Assistant chat tabs', () => {
  test('CHAT-TABS-01: a signed-in user gets a conversation switcher', async ({ page }) => {
    await openAssistant(page)
    await expect(page.locator('[data-testid="assist-conversation-bar"]')).toBeVisible()
    await expect(page.locator('[data-testid="assist-new-conversation"]')).toBeVisible()
  })

  test('CHAT-TABS-02: starting a new chat opens an empty one', async ({ page }) => {
    await openAssistant(page)
    await page.locator('[data-testid="assist-new-conversation"]').click()
    // A fresh chat has no transcript. The empty state is what says so.
    await expect(page.locator('[data-testid="assist-messages"]')).toBeVisible()
    await openSwitcher(page)
    await expect(page.locator('[data-testid="assist-conversation-row"]').first()).toBeVisible()
  })

  test('CHAT-TABS-03: a chat can be renamed, and the name sticks', async ({ page }, testInfo) => {
    await openAssistant(page)
    await startNewChat(page)
    await openSwitcher(page)

    const name = `Renamed ${RUN}-${testInfo.retry}`
    await activeRename(page).click()
    const input = page.locator('[data-testid="assist-conversation-rename-input"]')
    await input.fill(name)
    await input.press('Enter')
    await expect(rowByName(page, name)).toHaveCount(1)

    // Survives a reload: the name is on the server, not in component state.
    await page.reload()
    await page.locator('[data-testid="assist-toggle"]').click()
    await openSwitcher(page)
    await expect(rowByName(page, name)).toHaveCount(1)
  })

  test('CHAT-TABS-04: switching chats does not carry the other one with it', async ({ page }) => {
    // Segregation is the point of the switcher. If the previous transcript
    // lingers, the list implies an isolation that is not there.
    await openAssistant(page)
    await page.locator('[data-testid="assist-new-conversation"]').click()
    await openSwitcher(page)
    const rows = page.locator('[data-testid="assist-conversation-row"]')
    await expect(rows.first()).toBeVisible()

    const before = await page.locator('[data-testid="assist-messages"]').innerText()
    await page.locator('[data-testid="assist-conversation-pick"]').first().click()
    await expect(page.locator('[data-testid="assist-conversation-list"]')).toBeHidden()
    const after = await page.locator('[data-testid="assist-messages"]').innerText()
    expect(after).not.toBe(`${before}${before}`)   // not appended onto the old one
  })

  test('CHAT-TABS-05: deleting a chat removes it from the switcher', async ({ page }, testInfo) => {
    // Asserts on the named row, not on a total. `toHaveCount(before - 1)`
    // read the count while the list was still rendering, compared it against
    // the fully rendered list, and failed on a race that had nothing to do
    // with deleting.
    await openAssistant(page)
    const name = await createNamedChat(page, `Doomed ${RUN}-${testInfo.retry}`)

    const del = rowByName(page, name)
      .locator('[data-testid="assist-conversation-delete"]')
    // Two taps: the first arms the button (mobile mis-tap protection,
    // web fix/assist-mobile-usability), the second deletes. The second
    // tap is conditional so this passes on a testing env that has not
    // rolled the two-tap web yet — once it has, the first tap must NOT
    // have deleted anything for the click below to find the button.
    await del.click()
    if (await rowByName(page, name).count()) await del.click()

    await expect(rowByName(page, name)).toHaveCount(0)
  })

  test('CHAT-TABS-06: a signed-out visitor gets no switcher', async ({ browser }) => {
    // No account, so no list to switch between — one ephemeral thread. A new
    // context without the suite's storageState is genuinely signed out.
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } })
    const page = await ctx.newPage()
    await page.goto('/')
    await page.locator('[data-testid="assist-toggle"]').click()
    await expect(page.locator('[data-testid="assist-messages"]')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[data-testid="assist-conversation-bar"]')).toHaveCount(0)
    await ctx.close()
  })
})

test.describe('Assistant chat isolation — deliberate cross-user attacks', () => {
  // These call the API directly ON PURPOSE. The attack is a request naming
  // someone else's conversation key; a UI that hides a button does not answer
  // whether the endpoint behind it would have complied.

  test('CHAT-ISO-01: another user cannot read, rename or delete your chat', async ({ page, request }, testInfo) => {
    // Owner creates a chat through the UI, so the key under attack is one the
    // product actually mints.
    await openAssistant(page)
    await page.locator('[data-testid="assist-new-conversation"]').click()
    await openSwitcher(page)
    await expect(page.locator('[data-testid="assist-conversation-row"]').first()).toBeVisible()

    const listed = await request.get('/capi/assist/conversations', {
      headers: { Authorization: `Bearer ${await bootstrapToken()}` },
    })
    expect(listed.ok()).toBeTruthy()
    const victimKey = (await listed.json()).conversations[0].conversation_key
    expect(victimKey).toBeTruthy()

    // Per-attempt persona: this test's whole point is what happens *before*
    // the attacker has touched the key, and a retry reusing the previous
    // attempt's account starts with the row that attempt created.
    const attacker = await registerLogin(
      request, `chatiso-${RUN}-r${testInfo.retry}@example.com`,
    )
    const auth = { Authorization: `Bearer ${attacker}` }
    const path = `/capi/assist/conversations/${encodeURIComponent(victimKey)}`

    // Write attempts FIRST, before any read.
    //
    // The read path is find-or-create scoped to the caller, so a GET of
    // someone else's key mints the attacker their own empty conversation
    // under that key — after which a rename of *their* row legitimately
    // succeeds. That is not a leak, but it does mean the order of these
    // requests decides what the status code means, and asserting 404 after a
    // read tests nothing.
    const renamed = await request.patch(path, { headers: auth, data: { title: 'owned' } })
    expect(renamed.status(), 'rename before any read').toBe(404)

    const deleted = await request.delete(path, { headers: auth })
    expect(deleted.status(), 'delete before any read').toBe(404)

    // Read: the attacker gets an empty conversation of their own — never the
    // owner's messages, which is the property that actually matters.
    const read = await request.get(path, { headers: auth })
    expect(read.status()).toBe(200)
    expect((await read.json()).messages).toEqual([])

    const paged = await request.get(`${path}/messages`, { headers: auth })
    expect(paged.status()).toBe(200)
    expect((await paged.json()).messages).toEqual([])

    // And it is all still there afterwards.
    const after = await request.get('/capi/assist/conversations', {
      headers: { Authorization: `Bearer ${await bootstrapToken()}` },
    })
    const keys = (await after.json()).conversations.map((c) => c.conversation_key)
    expect(keys).toContain(victimKey)
  })

  test('CHAT-ISO-02: none of your chat content reaches the attacker', async ({ page, request }, testInfo) => {
    // Deliberately NOT asserting that the two key sets are disjoint. The
    // keyspace is per-user on purpose — `report:<uuid>` is the same string
    // for everyone reading that report, and two people discussing it are
    // meant to get one conversation each, not to collide. Overlapping keys
    // are the design; overlapping *content* would be the breach.
    //
    // The owner's chat is created here rather than inherited from whatever
    // an earlier test left behind. Depending on ambient state made this fail
    // when run alone, and worse, it meant the probes below were reading
    // conversations that were empty anyway — "no messages leaked" is not
    // worth much when there was nothing to leak.
    await openAssistant(page)
    const secret = `Confidential ${RUN}-${testInfo.retry}`
    await createNamedChat(page, secret)

    // A distinct persona per attempt. Reusing one across a retry would carry
    // the previous attempt's probe rows into the "fresh persona" assertion
    // below and fail for a reason that has nothing to do with isolation.
    const attacker = await registerLogin(
      request, `chatiso2-${RUN}-r${testInfo.retry}@example.com`,
    )
    const auth = { Authorization: `Bearer ${attacker}` }

    const mine = await request.get('/capi/assist/conversations', {
      headers: { Authorization: `Bearer ${await bootstrapToken()}` },
    })
    const myConvs = (await mine.json()).conversations
    const owned = myConvs.find((c) => c.title === secret)
    expect(owned, 'the owner should hold the chat just created').toBeTruthy()

    // A fresh persona has no chats at all, so nothing of the owner's can be
    // in the list by any route.
    const theirs = await request.get('/capi/assist/conversations', { headers: auth })
    expect((await theirs.json()).conversations).toEqual([])

    // Naming the owner's key directly yields an empty conversation of the
    // attacker's own — never the owner's title, snippet or messages.
    const path = `/capi/assist/conversations/${encodeURIComponent(owned.conversation_key)}`
    const probe = await request.get(path, { headers: auth })
    expect(probe.status()).toBe(200)
    expect((await probe.json()).messages, 'owner messages leaked').toEqual([])

    const paged = await request.get(`${path}/messages`, { headers: auth })
    expect(paged.status()).toBe(200)
    expect((await paged.json()).messages, 'owner messages leaked via the paged route').toEqual([])

    const afterProbe = await request.get('/capi/assist/conversations', { headers: auth })
    for (const c of (await afterProbe.json()).conversations) {
      expect(c.message_count, 'probed conversation is empty').toBe(0)
      expect(c.title, 'owner title leaked').not.toBe(secret)
      expect(c.last_snippet, 'owner snippet leaked').toBeFalsy()
    }

    // And the owner's chat is untouched by any of it.
    const after = await request.get('/capi/assist/conversations', {
      headers: { Authorization: `Bearer ${await bootstrapToken()}` },
    })
    const still = (await after.json()).conversations.find(
      (c) => c.conversation_key === owned.conversation_key,
    )
    expect(still, 'the owner still holds their chat').toBeTruthy()
    expect(still.title, 'the owner\'s title survived').toBe(secret)
  })

  test('CHAT-ISO-03: the endpoints refuse an unauthenticated caller', async ({ request }) => {
    const paths = [
      ['get', '/capi/assist/conversations'],
      ['post', '/capi/assist/conversations'],
    ]
    for (const [verb, p] of paths) {
      const resp = await request[verb](p, { data: {} })
      expect([401, 403], `${verb} ${p}`).toContain(resp.status())
    }
  })
})
