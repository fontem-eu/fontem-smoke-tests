/**
 * What a crawler actually receives.
 *
 * Lives here rather than in fontem-web/tests/e2e because THIS is the
 * suite the gitops promote workflow runs as its hard gate against
 * testing. fontem-web's own e2e directory is not wired into any
 * workflow, so a copy kept only there would guard nothing — which it
 * did, silently, until someone checked.
 *
 * Every request here goes through `request.get()`, not `page.goto()`, on
 * purpose: that fetches the raw HTML without executing JavaScript, which
 * is exactly what GPTBot, ClaudeBot, PerplexityBot and CCBot do. A test
 * driven through the browser would hydrate the SPA and pass while the
 * crawler-visible bytes stayed empty — which is how the bug these cover
 * survived in the first place.
 *
 * The bug: nginx fell back to `/index.html`, which IS the prerendered
 * homepage, so every route without its own file served the homepage's
 * title, description, JSON-LD and canonical. A canonical of `/` on
 * `/stories/<id>` tells Google that page is the homepage — an
 * instruction not to index it — while sitemap-stories.xml submitted
 * those very URLs.
 *
 * Assertions are on the canonical PATH, never the host. CANONICAL_URL is
 * not set per environment, so testing and staging both bake the
 * production origin; the host would differ by env but the path invariant
 * holds everywhere.
 */
import { test, expect } from '@playwright/test'

const canonicalOf = (html) => {
  const m = html.match(/<link rel="canonical" href="([^"]+)"/i)
  return m ? m[1] : null
}
const titleOf = (html) => {
  const m = html.match(/<title>([^<]*)<\/title>/i)
  return m ? m[1] : null
}
const metaOf = (html, name) => {
  const m = html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`, 'i'))
  return m ? m[1] : null
}

// Routes Vue Router owns on the client with no server-rendered page, so
// they get the SPA shell. A non-existent id is deliberate: the shell is
// served for any id, so these need no fixture data. (Entity routes left
// this list when they gained server-rendered pages: an unknown company
// is a 404 now — see 'server-rendered pages' below.)
const SPA_ROUTES = [
  '/stories/00000000-0000-0000-0000-000000000000',
  '/petitions/does-not-exist',
  '/discussions/does-not-exist',
  '/debates/does-not-exist',
]

const hrefsOf = (html, prefix) => [...html.matchAll(/href="([^"]+)"/g)]
  .map((m) => m[1]).filter((h) => h.startsWith(prefix))

const visibleWords = (html) => html
  .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/g, ' ')
  .replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length

const jsonLdTypes = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  .map((m) => JSON.parse(m[1])['@type'])

/** The first entity URL a sitemap shard advertises, as a path. */
async function firstFromShard(request, shard) {
  const body = await (await request.get(shard)).text()
  const loc = body.match(/<loc>([^<]+)<\/loc>/)
  return loc ? new URL(loc[1]).pathname : null
}

test.describe('crawler-visible HTML', () => {
  test('a prerendered page points its canonical at itself', async ({ request }) => {
    const html = await (await request.get('/about')).text()
    const canonical = canonicalOf(html)
    expect(canonical, '/about must carry a canonical').toBeTruthy()
    expect(new URL(canonical).pathname).toBe('/about')
  })

  test('the homepage points its canonical at the root', async ({ request }) => {
    const html = await (await request.get('/')).text()
    expect(new URL(canonicalOf(html)).pathname).toBe('/')
  })

  for (const route of SPA_ROUTES) {
    test(`${route} does not claim to be the homepage`, async ({ request }) => {
      const res = await request.get(route)
      expect(res.status()).toBe(200)
      const html = await res.text()

      // The regression. Either no canonical (correct — Google then uses
      // the request URL) or one that names this page. Never the root.
      const canonical = canonicalOf(html)
      if (canonical !== null) {
        expect(new URL(canonical).pathname,
          `${route} canonical must not point at another page`).toBe(route)
      }

      // The landing's ItemList describes the feed, not whatever page
      // fell back to the shell; shipping it here misdescribes the page.
      expect(html).not.toContain('"@type":"ItemList"')
    })
  }

  test('SPA routes do not all share the homepage title', async ({ request }) => {
    const home = titleOf(await (await request.get('/')).text())
    for (const route of SPA_ROUTES) {
      const title = titleOf(await (await request.get(route)).text())
      expect(title, `${route} needs a title`).toBeTruthy()
      expect(title, `${route} must not reuse the homepage title`).not.toBe(home)
    }
  })

  test('prerendered pages each have a distinct title', async ({ request }) => {
    const paths = ['/', '/about', '/privacy', '/data-quality', '/sparql', '/communications']
    const titles = []
    for (const p of paths) titles.push(titleOf(await (await request.get(p)).text()))
    expect(titles.every(Boolean)).toBe(true)
    expect(new Set(titles).size, 'duplicate titles collapse in search results')
      .toBe(paths.length)
  })

  test('meta stays inside what a search result renders', async ({ request }) => {
    for (const p of ['/', '/about', '/privacy', '/data-quality', '/sparql', '/communications']) {
      const html = await (await request.get(p)).text()
      expect(titleOf(html).length, `${p} title`).toBeLessThanOrEqual(60)
      expect(metaOf(html, 'description').length, `${p} description`).toBeLessThanOrEqual(160)
    }
  })
})

test.describe('crawler discovery', () => {
  test('robots.txt allows the AI crawlers and names the sitemap', async ({ request }) => {
    const body = await (await request.get('/robots.txt')).text()
    for (const bot of ['GPTBot', 'ClaudeBot', 'PerplexityBot', 'CCBot', 'Googlebot']) {
      expect(body, `${bot} should be addressed explicitly`).toContain(bot)
    }
    expect(body).toMatch(/^Sitemap:\s*https?:\/\/\S+\/sitemap\.xml$/m)
  })

  test('the sitemap index resolves to child sitemaps that carry URLs', async ({ request }) => {
    // ~160 shards (five kinds per country): each one is fetched.
    test.setTimeout(300_000)
    const index = await (await request.get('/sitemap.xml')).text()
    expect(index).toContain('<sitemapindex')
    const children = [...index.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
    expect(children.length, 'the index must list child sitemaps').toBeGreaterThan(0)

    let total = 0
    for (const child of children) {
      // Fetch by path so this works against whichever env BASE_URL names,
      // rather than following the baked production origin.
      const res = await request.get(new URL(child).pathname)
      expect(res.status(), `${child} must be fetchable`).toBe(200)
      const body = await res.text()
      expect(body, `${child} must be a urlset`).toContain('<urlset')
      total += (body.match(/<url>/g) || []).length
    }
    // In aggregate, not per shard. Company shards are per country, and a
    // country with no listed companies yet is legitimately empty — that
    // is data, not a broken sitemap.
    expect(total, 'the sitemap as a whole must advertise URLs').toBeGreaterThan(0)
  })

  test('company shards are sharded per country, small states included', async ({ request }) => {
    const index = await (await request.get('/sitemap.xml')).text()
    // A global "top N" would bury these entirely; each gets its own file.
    for (const code of ['MLT', 'CYP', 'LUX', 'EST', 'LIE']) {
      expect(index, `${code} needs its own shard`).toContain(`/sitemap-companies-${code}.xml`)
    }
  })

  test('authority shards are advertised per country too', async ({ request }) => {
    // Held out until /authority/:authority_id rendered the full entity
    // page — the SPA catch-all used to answer 200 with a not-found view,
    // so these would have been ~16,000 soft-404s.
    const index = await (await request.get('/sitemap.xml')).text()
    for (const code of ['MLT', 'CYP', 'LUX', 'EST', 'LIE']) {
      expect(index, `${code} needs an authority shard`)
        .toContain(`/sitemap-authorities-${code}.xml`)
    }
  })

  test('an advertised entity URL is actually served', async ({ request }) => {
    // The soft-404 guard, from the crawler's side: what the shards point
    // at has to be a real page with content, not the catch-all.
    for (const shard of ['/sitemap-companies-DEU.xml', '/sitemap-authorities-DEU.xml']) {
      const p = await firstFromShard(request, shard)
      expect(p, `${shard} should advertise a URL`).toBeTruthy()
      const res = await request.get(p)
      expect(res.status(), p).toBe(200)
      expect(await res.text(), `${p} must be server-rendered`).toMatch(/<h1>[^<]+<\/h1>/)
    }
  })

  test('the newer shards are served, even before their first nightly pick', async ({ request }) => {
    for (const shard of ['/sitemap-contracts-DEU.xml', '/sitemap-grants-CZE.xml', '/sitemap-lobbyists.xml']) {
      const res = await request.get(shard)
      expect(res.status(), shard).toBe(200)
      expect(await res.text(), shard).toContain('<urlset')
    }
  })

  test('every URL the core sitemap advertises is actually served', async ({ request }) => {
    // Includes a page per country, each one a server render.
    test.setTimeout(300_000)
    const body = await (await request.get('/sitemap-core.xml')).text()
    const locs = [...body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname)
    expect(locs.length).toBeGreaterThan(0)
    for (const p of locs) {
      expect((await request.get(p)).status(), `${p} is in the sitemap`).toBe(200)
    }
  })
})

/**
 * What a search engine renders. Google and Bing index a page as it stands
 * after its JavaScript has run. robots.txt used to disallow /api/ and
 * /capi/, so the app could load nothing and replaced every server-rendered
 * page with "This page could not be loaded", and Search Console indexed
 * almost none of them (2026-12-20). An indexing crawler now gets the
 * server-rendered page without the app bundle (fontem-web
 * server/crawlerPage.js), and the APIs are open to renderers but never
 * indexed themselves.
 */
const GOOGLEBOT = 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'

test.describe('what a search engine renders', () => {
  test('Googlebot gets an entity page without the app that would replace it', async ({ request }) => {
    const p = await firstFromShard(request, '/sitemap-authorities-DEU.xml')
    const res = await request.get(p, { headers: { 'User-Agent': GOOGLEBOT } })
    expect(res.status(), p).toBe(200)
    const html = await res.text()
    expect(html).toMatch(/<h1>[^<]+<\/h1>/)
    expect(new URL(canonicalOf(html)).pathname).toBe(p)
    expect(html, 'no app bundle for a crawler').not.toContain('type="module"')
    expect(jsonLdTypes(html)).toContain('GovernmentOrganization')
    // Everyone else still gets the app.
    expect(await (await request.get(p)).text()).toContain('type="module"')
  })

  test('the SPA shell keeps its app, even for Googlebot', async ({ request }) => {
    // A shell without the bundle is an empty page.
    const html = await (await request.get('/petitions', { headers: { 'User-Agent': GOOGLEBOT } })).text()
    expect(html).toContain('type="module"')
  })

  test('robots.txt leaves the APIs open to renderers', async ({ request }) => {
    const body = await (await request.get('/robots.txt')).text()
    expect(body).not.toMatch(/^Disallow:\s*\/api\/?\s*$/m)
    expect(body).not.toMatch(/^Disallow:\s*\/capi\/?\s*$/m)
  })

  test('no API answer is indexed as a page of its own', async ({ request }) => {
    for (const p of ['/api/countries', '/capi/health']) {
      const res = await request.get(p)
      expect(res.headers()['x-robots-tag'], p).toBe('noindex')
    }
  })
})

/**
 * What GPTBot, ClaudeBot, ChatGPT's and Claude's link fetchers, Perplexity
 * and CCBot read: none of them run JavaScript, so the entity pages are
 * rendered on the server (fontem-web src/ssr/pages.js). Entities come from
 * the environment's own sitemap and pages, so no fixture data is needed.
 */
test.describe('server-rendered pages', () => {
  test('a company page carries its facts, a canonical and Organization JSON-LD', async ({ request }) => {
    const p = await firstFromShard(request, '/sitemap-companies-DEU.xml')
    const html = await (await request.get(p)).text()
    expect(new URL(canonicalOf(html)).pathname).toBe(p)
    expect(html).toMatch(/<h1>[^<]+<\/h1>/)
    expect(titleOf(html)).not.toMatch(/^Dargle — check claims/)
    expect(jsonLdTypes(html)).toContain('Organization')
    expect(visibleWords(html), 'a reader without JS must get the page, not a shell').toBeGreaterThan(60)
  })

  test('an authority page links its contracts, and a contract page renders', async ({ request }) => {
    const p = await firstFromShard(request, '/sitemap-authorities-DEU.xml')
    const html = await (await request.get(p)).text()
    expect(jsonLdTypes(html)).toContain('GovernmentOrganization')
    const contracts = hrefsOf(html, '/contract/')
    expect(contracts.length, `${p} should link its contracts`).toBeGreaterThan(0)
    const res = await request.get(contracts[0])
    expect(res.status(), contracts[0]).toBe(200)
    const contract = await res.text()
    expect(contract).toMatch(/<h1>[^<]+<\/h1>/)
    expect(new URL(canonicalOf(contract)).pathname).toBe(contracts[0])
  })

  test('a public body\'s page says whom it buys from, in which sectors, and where', async ({ request }) => {
    // The server-rendered page used to stop at two short contract lists; what
    // a search engine indexes is now what the app shows (fontem-web #1009).
    const p = await firstFromShard(request, '/sitemap-authorities-DEU.xml')
    const html = await (await request.get(p)).text()
    for (const heading of ['Largest contracts', 'Most recent contracts', 'Main suppliers', 'Main sectors', 'Where its suppliers are']) {
      expect(html, `${p} should have "${heading}"`).toContain(`<h2>${heading}</h2>`)
    }
    expect(visibleWords(html), 'a reader without JS must get the page, not a skeleton').toBeGreaterThan(300)
  })

  test("a politician's page is readable and may be indexed", async ({ request }) => {
    const p = await firstFromShard(request, '/sitemap-politicians.xml')
    expect(p).toMatch(/^\/politician\/\d+$/)
    const res = await request.get(p)
    expect(res.headers()['x-robots-tag']).toBeUndefined()
    const html = await res.text()
    expect(new URL(canonicalOf(html)).pathname).toBe(p)
    expect(metaOf(html, 'robots') || '').not.toContain('noindex')
    expect(jsonLdTypes(html)).toContain('Person')
    expect(visibleWords(html), 'a reader without JS must get the page, not a shell').toBeGreaterThan(60)
  })

  test('search works without JavaScript and stays out of indexes', async ({ request }) => {
    // A specific name: a word as common as "gmbh" can hit the search's
    // 5 s budget on a cold cache, and the page then (rightly) lists nothing.
    // Even "siemens" does on a cold database (504 on 2026-11-03, 0.8 s minutes
    // later). What a timed-out read fetched stays cached, so trying again gets
    // further: this checks the page, not how warm testing is.
    await expect(async () => {
      const res = await request.get('/search?q=siemens')
      expect(res.status()).toBe(200)
      const html = await res.text()
      expect(html).toContain('action="/search" method="get"')
      expect(metaOf(html, 'robots')).toBe('noindex, follow')
      const entityLinks = [...html.matchAll(/href="\/(?:company|authority|contract|lobbyist|grant)\//g)]
      expect(entityLinks.length, 'results link to entity pages').toBeGreaterThan(0)
    }).toPass({ timeout: 90_000, intervals: [5_000] })
  })

  test('the home page says what Dargle is, not "Loading"', async ({ request }) => {
    const html = await (await request.get('/')).text()
    expect(html).toContain('checking claims about Europe against the numbers')
    expect(jsonLdTypes(html)).toEqual(expect.arrayContaining(['Organization', 'WebSite']))
  })

  test('countries and a country page', async ({ request }) => {
    // Trade data is loaded in prod only; testing and staging list none, and
    // /countries then (rightly) links no country.
    const data = await (await request.get('/api/countries')).json()
    test.skip(!data.countries?.some((c) => c.reporter), 'no trade data in this environment')
    const list = await (await request.get('/countries')).text()
    const country = hrefsOf(list, '/country/')[0]
    expect(country).toBeTruthy()
    const res = await request.get(country)
    expect(res.status(), country).toBe(200)
    expect(await res.text()).toMatch(/<h1>[^<]+<\/h1>/)
  })

  test('a missing entity is a 404 that nothing indexes', async ({ request }) => {
    for (const p of ['/company/does-not-exist', '/authority/does-not-exist', '/contract/does-not-exist']) {
      const res = await request.get(p)
      expect(res.status(), p).toBe(404)
      expect(metaOf(await res.text(), 'robots'), p).toBe('noindex')
    }
  })

  test('an unknown URL is a 404, not a 200 shell', async ({ request }) => {
    const res = await request.get('/no-such-page/really')
    expect(res.status()).toBe(404)
    expect(res.headers()['x-robots-tag']).toBe('noindex')
  })

  test('a redirect-only route answers 301', async ({ request }) => {
    const res = await request.get('/feed', { maxRedirects: 0 })
    expect(res.status()).toBe(301)
    expect(res.headers().location).toBe('/')
  })

  test('a contract link built from its OJ S reference reaches the publication number', async ({ request }) => {
    // 1.6M pre-eForms contracts are stored as "2019/S 200-484950", which no
    // proxy passes as one path segment; their pages live at "484950-2019".
    for (const p of ['/contract/2019%2FS%20200-484950', '/contract/2019/S%20200-484950']) {
      const res = await request.get(p, { maxRedirects: 0 })
      expect(res.status(), p).toBe(301)
      expect(res.headers().location, p).toBe('/contract/484950-2019')
    }
  })

  test('private pages are marked noindex', async ({ request }) => {
    const res = await request.get('/login')
    expect(res.status()).toBe(200)
    expect(res.headers()['x-robots-tag']).toBe('noindex')
  })

  test('llms.txt guides an assistant to the readable pages', async ({ request }) => {
    const res = await request.get('/llms.txt')
    expect(res.status()).toBe(200)
    const body = await res.text()
    expect(body).toMatch(/^# Dargle/)
    expect(body).toContain('/search?q=')
  })
})
