// The social user: reads discussions on the entities everyone is talking
// about, and writes — comments, replies, now and then a new discussion —
// gives voices, follows, reports. Every post goes through the moderation
// worker; the user waits for its outcome the way the composer does.
import { sleep } from 'k6'
import { ids, SOCIAL_ACCOUNTS, pick, chance, think } from './config.js'
import { get, post, login, checkTime } from './http.js'

// The "hot" entities: a few of each kind, so threads collect comments and
// several users write into the same discussion at once.
const HOT = [
  ...ids.company.slice(0, 6).map((id) => ['company', id]),
  ...ids.authority.slice(0, 6).map((id) => ['authority', id]),
  ...ids.contract.slice(0, 4).map((id) => ['contract', id]),
  ...ids.cohesion.slice(0, 4).map((id) => ['grant', id]),
  ...ids.lobbyist.slice(0, 4).map((id) => ['lobbyist', id]),
]

const COMMENTS = [
  'The same supplier keeps winning here. Has anyone compared the bids?',
  'The amounts on this page do not match what the council published last year.',
  'Good find. The contract value doubled after the modification notice.',
  'Is there a reason only one bidder took part?',
  'Here is the audit report on this programme: /grant/Q7447902',
  'Interesting — the parent company is registered abroad.',
  'Who signed off on this? The minutes should be public.',
  'Contratos repetidos com a mesma empresa, ano após ano.',
  'Dieselbe Firma, drei Aufträge in einem Monat.',
  'Les montants semblent très élevés pour ce type de travaux.',
]

/** Wait for a post's check the way the composer does: every 1.5 s, at most 45 s. */
function awaitCheck(postId, token) {
  const started = Date.now()
  for (let i = 0; i < 30; i += 1) {
    const res = get(`/capi/discussions/posts/${postId}`, 'discussions post status', token)
    if (res.status === 200 && res.json('status') !== 'pending') break
    sleep(1.5)
  }
  checkTime.add(Date.now() - started)
}

export function social() {
  const email = SOCIAL_ACCOUNTS[(__VU - 1) % SOCIAL_ACCOUNTS.length]
  const token = login(email)
  const [type, id] = pick(HOT)

  const list = get(`/capi/discussions?entity_type=${type}&entity_id=${encodeURIComponent(id)}&sort=${chance(0.5) ? 'voices' : 'recent'}`,
    'discussions list', token)
  const threads = list.status === 200 ? list.json('items') || [] : []
  const thread = threads.length ? pick(threads) : null
  let detail = null
  if (thread) {
    const res = get(`/capi/discussions/${thread.id}`, 'discussions thread', token)
    detail = res.status === 200 ? res.json() : null
  }
  sleep(think(8)) // reading

  if (!thread || chance(0.06)) {
    const res = post('/capi/discussions', {
      entity_type: type, entity_id: id,
      title: `[load] ${pick(['Same winner again?', 'Why one bidder?', 'Missing documents', 'Who checks this?'])}`,
      body: pick(COMMENTS),
    }, 'discussions start', token)
    if (res.status === 201) awaitCheck(res.json('posts.0.id'), token)
  } else if (detail && detail.status === 'published') {
    const roll = Math.random() // NOSONAR: load-test choices, not security
    if (roll < 0.35) {
      const res = post(`/capi/discussions/${thread.id}/posts`, { body: pick(COMMENTS) }, 'discussions comment', token)
      if (res.status === 201) awaitCheck(res.json('id'), token)
    } else if (roll < 0.47) {
      const others = (detail.posts || []).filter((p) => !p.is_opening && p.status === 'published')
      if (others.length) {
        const res = post(`/capi/discussions/${thread.id}/posts`, { body: pick(COMMENTS), reply_to: pick(others).id },
          'discussions reply', token)
        if (res.status === 201) awaitCheck(res.json('id'), token)
      }
    } else if (roll < 0.75) {
      if (!thread.mine) post(`/capi/discussions/${thread.id}/voice`, null, 'discussions voice', token)
    } else if (roll < 0.85) {
      post(`/capi/discussions/${thread.id}/follow`, null, 'discussions follow', token)
    } else if (roll < 0.95) {
      get('/capi/discussions/following?limit=20', 'discussions following', token)
    } else {
      const theirs = (detail.posts || []).filter((p) => !p.mine && p.status === 'published')
      if (theirs.length && chance(0.4)) {
        post(`/capi/discussions/posts/${pick(theirs).id}/report`, { reason: 'off_topic', details: 'load test' },
          'discussions report', token)
      }
    }
  }
  sleep(think(30))
}
