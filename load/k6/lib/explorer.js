// The data explorer: asks questions of the data. What the assistant would
// run for them — searches, entity investigations, aggregates, graph and
// Data Studio queries — is drawn up here instead of generated, so no
// hosted-model tokens are spent. Now and then they do use the assistant: on
// the scripted test model, which drives the real assistant pipeline (tool
// calls against the live APIs, streaming, conversation storage) and only
// fakes the words.
import { sleep } from 'k6'
import http from 'k6/http'
import { BASE, ids, EXPLORER_ACCOUNTS, pick, chance, think } from './config.js'
import { get, post, login, params, record, turnTime } from './http.js'

const COUNTRIES = ['PRT', 'ESP', 'FRA', 'DEU', 'ITA', 'POL', 'CZE', 'NLD', 'BEL', 'AUT', 'ROU', 'HUN']

// The questions an analyst asks, as Data Studio queries (read-only proxy,
// 8 s cap). Some are cheap lookups, some aggregate a whole country.
const CYPHER = [
  ['top suppliers in a country', 'MATCH (ct:Contract {country: $country})-[:AWARDED_TO]-(co:Company) RETURN co.name AS supplier, count(ct) AS contracts ORDER BY contracts DESC LIMIT 20', () => ({ country: pick(COUNTRIES) })],
  ['company biggest contracts', 'MATCH (c:Company {gmr_id: $id})-[:AWARDED_TO]-(ct:Contract) RETURN ct.title AS title, ct.value_eur AS value ORDER BY value DESC LIMIT 25', () => ({ id: pick(ids.company) })],
  ['authority top suppliers', 'MATCH (a:Authority {authority_id: $id})-[:AWARDED]-(ct:Contract)-[:AWARDED_TO]-(c:Company) RETURN c.name AS supplier, count(*) AS contracts, sum(ct.value_eur) AS value ORDER BY value DESC LIMIT 20', () => ({ id: pick(ids.authority) })],
  ['ownership chain', 'MATCH p=(c:Company {gmr_id: $id})-[:SUBSIDIARY_OF*1..3]->(parent:Company) RETURN [n IN nodes(p) | n.name] AS chain LIMIT 10', () => ({ id: pick(ids.company) })],
  ['lobbyist filers', 'MATCH (l:Lobbyist {disclosure_id: $id})-[:FILED_BY]->(e) RETURN l.name AS lobbyist, labels(e)[0] AS kind, e.name AS name LIMIT 10', () => ({ id: pick(ids.lobbyist) })],
  ['largest grants in a country', "MATCH (d:Disclosure {system: 'eu-cohesion'}) WHERE d.detail_country = $country RETURN d.title AS title, d.detail_eu_contribution AS eu ORDER BY eu DESC LIMIT 20", () => ({ country: pick(COUNTRIES) })],
  ['single-bid share', 'MATCH (ct:Contract {country: $country}) WHERE ct.bidder_count IS NOT NULL RETURN ct.bidder_count = 1 AS single_bid, count(*) AS n', () => ({ country: pick(COUNTRIES) })],
]
const SQL = [
  "SELECT r.name AS region, o.value AS offences FROM observation o JOIN nuts_region r ON r.code = o.geo_code WHERE o.dataset_code = 'crim_off_cat' ORDER BY o.time DESC, o.value DESC LIMIT 50",
  'SELECT dataset_code, count(*) AS observations FROM observation GROUP BY dataset_code ORDER BY observations DESC LIMIT 20',
]

function studioQuery() {
  if (chance(0.8)) {
    const [name, query, args] = pick(CYPHER)
    post('/api/query/cypher', { query, params: args() }, `studio cypher: ${name}`, null, { timeout: '30s' })
  } else {
    post('/api/query/sql', { query: pick(SQL) }, 'studio sql', null, { timeout: '30s' })
  }
}

function investigate() {
  // search_entities, then investigate_entity on what came back.
  const term = pick(ids.terms)
  get(`/api/search/results?q=${encodeURIComponent(term)}&limit=20`, 'search results')
  sleep(think(4))
  if (chance(0.5)) {
    const id = pick(ids.company)
    http.batch([
      ['GET', `${BASE}/api/companies/${id}`, null, params('company profile')],
      ['GET', `${BASE}/api/companies/${id}/contracts?limit=50`, null, params('company contracts')],
      ['GET', `${BASE}/api/companies/${id}/cohesion-grants`, null, params('company grants')],
    ]).forEach(record)
  } else {
    const id = pick(ids.authority)
    http.batch([
      ['GET', `${BASE}/api/authorities/${id}`, null, params('authority profile')],
      ['GET', `${BASE}/api/authorities/${id}/contracts?limit=50`, null, params('authority contracts')],
    ]).forEach(record)
  }
}

function aggregates() {
  http.batch([
    ['GET', `${BASE}/api/contracts/single-bidder-by-country`, null, params('single-bidder by country')],
    ['GET', `${BASE}/api/contracts/sectors`, null, params('contract sectors')],
  ]).forEach(record)
}

let modelChosen = false
function assistantTurn(token) {
  if (!modelChosen) {
    record(http.put(`${BASE}/capi/assist/models`, JSON.stringify({ model_id: 'mock-e2e' }), params('assist pick model', token)))
    modelChosen = true
  }
  const scenario = chance(0.7) ? 'toolchain' : 'marathon'
  const started = Date.now()
  const res = post('/capi/assist/chat/stream', {
    message: `E2E-SCENARIO: ${scenario} Who wins the most public contracts in this region, and from whom?`,
    conversation_key: `loadtest:${__VU}:${__ITER}`,
  }, `assistant turn (${scenario})`, token, { timeout: '180s' })
  turnTime.add(Date.now() - started, { scenario, ok: String(res.status === 200) })
}

export function explorer() {
  const email = EXPLORER_ACCOUNTS[(__VU - 1) % EXPLORER_ACCOUNTS.length]
  const token = login(email)
  investigate()
  sleep(think(10))
  studioQuery()
  sleep(think(10))
  if (chance(0.3)) aggregates()
  if (chance(0.4)) {
    assistantTurn(token)
    sleep(think(15))
  }
  studioQuery()
  sleep(think(15))
}
