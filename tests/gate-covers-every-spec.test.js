// Every spec runs in the promotion gate.
//
// The chromium project used to name its specs one by one. Two written after
// the list (parliament, profile) were in no project and never ran anywhere,
// and the gate's command named only two of the three projects, so the mobile
// suite never ran either. Its tests had been failing for eleven days when
// that was found (2026-12-20). These checks fail the build instead.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import config from '../playwright.config.js'

const asList = (v) => (v == null ? [] : [v].flat())
const hits = (patterns, file) => asList(patterns).some((re) => re.test(file))

function owners(file) {
  return config.projects.filter((p) => (p.testMatch == null || hits(p.testMatch, file))
    && !hits(p.testIgnore, file))
}

const specs = fs.readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.spec.js'))

test('there are specs to check', () => {
  assert.ok(specs.length > 10, `found ${specs.length}`)
})

test('every spec belongs to exactly one project', () => {
  for (const file of specs) {
    const names = owners(file).map((p) => p.name)
    assert.equal(names.length, 1, `${file} is in ${names.length ? names.join(' and ') : 'no project'}`)
  }
})

test('the gate and the image run every project, not a chosen few', () => {
  for (const [where, text] of [
    ['deployment/e2e-job.yaml', fs.readFileSync(new URL('../deployment/e2e-job.yaml', import.meta.url), 'utf8')],
    ['Dockerfile', fs.readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')],
  ]) {
    const runs = text.split('\n').filter((l) => l.includes('"playwright", "test"'))
    assert.ok(runs.length, `${where} runs no suite`)
    for (const line of runs) assert.ok(!line.includes('--project'), `${where} picks projects: ${line.trim()}`)
  }
})

test('every project runs in a browser the image installs', () => {
  const dockerfile = fs.readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')
  const installed = (dockerfile.match(/npx playwright install ([a-z -]+)/) || [])[1]?.split(/\s+/) || []
  for (const p of config.projects) {
    if (p.name === 'extensions') continue // starts its own browsers (see the spec)
    const browser = p.use?.browserName || p.use?.defaultBrowserType || 'chromium'
    assert.ok(installed.includes(browser), `${p.name} needs ${browser}; the image installs ${installed.join(', ')}`)
  }
})
