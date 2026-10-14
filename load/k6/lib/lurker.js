// The lurker: arrives from a link on social media and clicks around, about
// once every five seconds, reading only. Each click replays the requests the
// browser sends when that page opens (mapped from the SPA's code; see
// load/README.md), weighted by how often a newcomer lands on each page.
//
// A visit starts with a cold load (the shell: session refresh, assistant
// history, language hint, then the landing page) and goes on for 6-15
// clicks of in-app navigation; then a new visitor takes the slot.
import { sleep } from 'k6'
import http from 'k6/http'
import { BASE, ids, pick, think, LANGS } from './config.js'
import { page, params, record, ANONYMOUS_OK } from './http.js'

const enc = encodeURIComponent
const YEAR_AGO = new Date(Date.now() - 365 * 24 * 3600 * 1000).toISOString().slice(0, 10)
const GRAPH_TYPES = 'Company,Contract,Authority,Person,Lobbyist'
const SEARCH_TYPES = 'company%2Cauthority%2Cperson%2Ceu_lobbying%2Cpetition%2Ccontract%2Ceu_cohesion%2Csanction%2Clegislation'

// Each page: [name, weight, (lang, data) => [[path, request name], ...]]
const PAGES = [
  ['feed', 14, (L) => [
    [`/capi/data-stories?scope=public&limit=20&offset=0&lang=${L}`, 'stories feed'],
    [`/capi/tags?lang=${L}`, 'tags'],
    [`/capi/discussions/recent?limit=4&offset=0&lang=${L}`, 'discussions recent'],
    [`/capi/briefings?lang=${L}`, 'briefings list'],
    [`/api/geo/client-region?lang=${L}`, 'geo client region'],
    [`/capi/briefings/public-investment?nuts=${pick(['PT', 'ES', 'FR', 'DE', 'IT', 'PL'])}&volume=10&lang=${L}`, 'briefing public-investment (country)'],
    [`/capi/briefings/public-investment?volume=3&lang=${L}`, 'briefing public-investment'],
  ]],
  ['search', 14, (L) => {
    const q = pick(ids.terms)
    return [
      [`/api/search?q=${enc(q.slice(0, 3))}&limit=10&lang=${L}`, 'typeahead'],
      [`/api/search?q=${enc(q)}&limit=10&lang=${L}`, 'typeahead'],
      [`/api/search/results?q=${enc(q)}&types=${SEARCH_TYPES}&limit=20&offset=0&lang=${L}`, 'search results'],
      [`/capi/data-stories/search?q=${enc(q)}&limit=20&offset=0&lang=${L}`, 'stories search'],
    ]
  }],
  ['company profile', 18, (L) => {
    const id = pick(ids.company)
    return [
      [`/api/${id}/fundamentals?years=1&lang=${L}`, 'fundamentals probe'],
      [`/capi/discussions/counts?entity_type=company&ids=${id}&lang=${L}`, 'discussions counts'],
      [`/api/${id}/fundamentals?years=10&lang=${L}`, 'fundamentals'],
      [`/api/companies/${id}?lang=${L}`, 'company profile'],
      [`/api/companies/${id}/contracts?limit=100&sort=recent&lang=${L}`, 'company contracts'],
      [`/api/companies/${id}/cohesion-grants?limit=100&lang=${L}`, 'company grants'],
    ]
  }],
  ['company graph', 5, (L) => {
    const id = pick(ids.company)
    return [
      [`/api/${id}/fundamentals?years=1&lang=${L}`, 'fundamentals probe'],
      [`/api/${id}/fundamentals?years=1&lang=${L}`, 'fundamentals probe'],
      [`/capi/discussions/counts?entity_type=company&ids=${id}&lang=${L}`, 'discussions counts'],
      [`/api/graph/${id}?depth=1&types=${GRAPH_TYPES}&since=${YEAR_AGO}&lang=${L}`, 'graph explorer'],
    ]
  }],
  ['company contracts', 4, (L) => {
    const id = pick(ids.company)
    return [
      [`/api/${id}/fundamentals?years=1&lang=${L}`, 'fundamentals probe'],
      [`/capi/discussions/counts?entity_type=company&ids=${id}&lang=${L}`, 'discussions counts'],
      [`/api/companies/${id}/contracts?limit=100&sort=${pick(['recent', 'value_desc'])}&lang=${L}`, 'company contracts'],
    ]
  }],
  ['company map', 3, (L) => {
    const id = pick(ids.company)
    return [
      [`/api/${id}/fundamentals?years=1&lang=${L}`, 'fundamentals probe'],
      [`/api/geo/entity/${id}/aggregate?level=0&metric=contracts&lang=${L}`, 'entity map aggregate'],
      [`/api/geo/nuts-boundaries?level=0&lang=${L}`, 'nuts boundaries'],
    ]
  }],
  ['company discussions', 2, (L) => {
    const id = pick(ids.company)
    return [
      [`/api/${id}/fundamentals?years=1&lang=${L}`, 'fundamentals probe'],
      [`/capi/discussions?entity_type=company&entity_id=${id}&sort=voices&limit=20&offset=0&lang=${L}`, 'discussions list'],
    ]
  }],
  ['authority profile', 12, (L) => {
    const id = pick(ids.authority)
    return [
      [`/capi/discussions/counts?entity_type=authority&ids=${id}&lang=${L}`, 'discussions counts'],
      [`/api/authorities/${id}?lang=${L}`, 'authority profile'],
      [`/api/authorities/${id}/contracts?limit=100&sort=recent&lang=${L}`, 'authority contracts'],
    ]
  }],
  ['authority graph', 3, (L) => {
    const id = pick(ids.authority)
    return [
      [`/api/authorities/${id}?lang=${L}`, 'authority profile'],
      [`/api/graph/${id}?depth=1&types=${GRAPH_TYPES}&since=${YEAR_AGO}&lang=${L}`, 'graph explorer'],
    ]
  }],
  ['contract', 10, (L) => {
    const id = pick(ids.contract)
    return [
      [`/api/contracts/${enc(id)}?lang=${L}`, 'contract detail'],
      [`/capi/discussions?entity_type=contract&entity_id=${enc(id)}&sort=voices&limit=20&offset=0&lang=${L}`, 'discussions list'],
    ]
  }],
  ['lobbyist', 5, (L) => {
    const id = pick(ids.lobbyist)
    return [
      [`/api/lobbyists/${enc(id)}?lang=${L}`, 'lobbyist'],
      [`/capi/discussions?entity_type=lobbyist&entity_id=${enc(id)}&sort=voices&limit=20&offset=0&lang=${L}`, 'discussions list'],
    ]
  }],
  ['grant', 5, (L) => {
    const id = pick(ids.cohesion)
    return [
      [`/api/cohesion-grants/${enc(id)}?lang=${L}`, 'grant'],
      [`/capi/discussions?entity_type=grant&entity_id=${enc(id)}&sort=voices&limit=20&offset=0&lang=${L}`, 'discussions list'],
    ]
  }],
  ['story', 4, (L, data) => {
    if (!data.stories.length) return [[`/capi/data-stories?scope=public&limit=20&offset=0&lang=${L}`, 'stories feed']]
    const id = pick(data.stories)
    return [
      [`/capi/data-stories/${id}?lang=${L}`, 'story'],
      [`/api/nuts/regions?names=none&limit=5000&lang=${L}`, 'nuts regions (all)'],
      [`/capi/data-stories/${id}/flowers?lang=${L}`, 'story flowers'],
      [`/capi/discussions?entity_type=story&entity_id=${id}&sort=voices&limit=10&offset=0&lang=${L}`, 'discussions list'],
    ]
  }],
  ['discussions', 3, (L) => [[`/capi/discussions/recent?limit=20&offset=0&lang=${L}`, 'discussions recent']]],
  ['discussion thread', 3, (L, data) => {
    const r = http.get(`${BASE}/capi/discussions/recent?limit=20&lang=${L}`, params('discussions recent', null, { keepBody: true }))
    record(r)
    const items = r.status === 200 ? r.json('items') || [] : []
    return items.length ? [[`/capi/discussions/${pick(items).id}?lang=${L}`, 'discussions thread']] : []
  }],
  // The Atlas since fontem-web#652: the catalogue and the richest 500
  // slices the dataset has at the chosen level; then ONE slice's series,
  // its coverage at that level, and the boundaries once.
  ['map', 2, (L, data) => {
    if (!data.datasets.length) return [[`/api/atlas/datasets?lang=${L}`, 'atlas datasets']]
    const { code, levels } = pick(data.datasets)
    const level = pick(levels && levels.length ? levels : [0])
    const first = http.batch([
      ['GET', `${BASE}/api/atlas/datasets?lang=${L}`, null, params('atlas datasets')],
      ['GET', `${BASE}/api/atlas/datasets/${enc(code)}/slice-stats?nuts_level=${level}&limit=500&lang=${L}`,
        null, params('atlas slice stats', null, { keepBody: true })],
    ])
    first.forEach(record)
    const slices = first[1].status === 200 ? first[1].json() || [] : []
    if (!slices.length) {
      return [[`/api/geo/nuts-boundaries?level=${level}&lang=${L}`, 'nuts boundaries']]
    }
    const dims = enc(JSON.stringify(slices[0].dimensions || {}))
    return [
      [`/api/atlas/series?dataset=${enc(code)}&nuts_level=${level}&dimensions=${dims}&lang=${L}`, 'atlas series'],
      [`/api/atlas/datasets/${enc(code)}/availability?nuts_level=${level}&dimensions=${dims}&lang=${L}`, 'atlas availability'],
      [`/api/geo/nuts-boundaries?level=${level}&lang=${L}`, 'nuts boundaries'],
    ]
  }],
  ['spending', 2, (L) => [
    [`/api/euro-tracker/me/country?lang=${L}`, 'euro-tracker country'],
    [`/api/euro-tracker/recommendations?country=${pick(['PRT', 'ESP', 'FRA', 'DEU'])}&limit=10&lang=${L}`, 'euro-tracker recommendations'],
  ]],
  ['petitions', 1, (L) => [
    [`/api/petitions?statuses=ONGOING&sort=supporters&limit=3&offset=0&lang=${L}`, 'petitions'],
    [`/api/petitions?statuses=SUBMITTED%2CVERIFICATION%2CANSWERED&sort=recent&limit=5&offset=0&lang=${L}`, 'petitions'],
  ]],
  ['data quality', 1, () => [
    ['/api/data-quality/cross-source-overlap', 'dq overview'],
    ['/api/data-quality/country-codes', 'dq overview'],
    ['/api/data-quality/field-completeness', 'dq overview'],
    ['/api/data-quality', 'dq overview'],
  ]],
]

function choosePage() {
  const total = ACTIVE.reduce((n, p) => n + p[1], 0)
  let r = Math.random() * total // NOSONAR: load-test choices, not security
  for (const p of ACTIVE) {
    r -= p[1]
    if (r < 0) return p
  }
  return ACTIVE[0]
}

// Per VU: where this visitor is in their visit.
let clicksLeft = 0
let lang = 'en'

// Pages left out of a run: EXCLUDE_PAGES="data quality,map".
const EXCLUDED = new Set((__ENV.EXCLUDE_PAGES || '').split(',').map((s) => s.trim()).filter(Boolean))
const ACTIVE = PAGES.filter((p) => !EXCLUDED.has(p[0]))

function coldLoad(data) {
  lang = pick(LANGS)
  clicksLeft = 6 + Math.floor(Math.random() * 10) // NOSONAR: load-test choices, not security
  // A newcomer's browser first downloads the app itself: index.html and the
  // scripts and styles it names (SHELL_ASSETS=1). Most of a first visit's
  // bytes are these.
  if (data.shellAssets && data.shellAssets.length) {
    page('app download', [['/', 'index.html', { discardBody: true }],
      ...data.shellAssets.map((a) => [a, 'app assets', { discardBody: true }])])
  }
  // The shell, before the landing page: session refresh (anonymous: 401),
  // the assistant's history probe (401), the one-off language hint.
  page('shell', [
    [`/capi/assist/conversations/global/messages?limit=30&lang=${lang}`, 'assistant history probe', { responseCallback: ANONYMOUS_OK }],
    ['/api/geo/client-language', 'geo client language'],
  ])
  record(http.post(`${BASE}/capi/auth/refresh`, null, params('auth refresh (anonymous)', null, { responseCallback: ANONYMOUS_OK })))
}

export function lurker(data) {
  if (clicksLeft <= 0) coldLoad(data)
  const [name, , build] = choosePage()
  const started = Date.now()
  const requests = build(lang, data)
  if (requests.length) page(name, requests, started)
  clicksLeft -= 1
  sleep(think(5))
}
