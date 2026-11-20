// Static lint over the e2e specs' assistant turns. Runs as a regular
// `node --test` suite (no Playwright, no browser, ~10 ms): a mistake here
// fails before anyone discovers it via a 15-minute promote gate.
//
// Every assistant turn the gate sends is scripted. The test puts the
// account on `mock-e2e` and names a script with "E2E-SCENARIO: <name>"
// (fontem-community-api src/assistant/mock_llm.py). Two mistakes are cheap
// to make and expensive to find:
//
//   - A script name the mock does not have. It answers "MOCK-OK: no
//     scenario requested; nothing to do." and the test fails later, on a
//     tool call that never happened, looking like a platform bug.
//   - Selecting any other model. The only real one left is hosted and paid
//     per turn: on the gate it would spend money on every promotion and trip
//     the shared account's daily spending cap. Real-model behaviour is the
//     metered eval harness's to measure, in fontem-community-api.
//
// This file used to check that prompts telling a real model to "Use the X
// tool" named a tool the server offered. No prompt addresses a real model
// now, and the mock ignores the prose after the script name, so that check
// went with them.
//
// SCRIPTS mirrors `SCRIPTS` in mock_llm.py by hand, as the tool catalogue
// was: it changes rarely, and a cross-repo build step would be heavier than
// the mistake it guards against. Add a script there first, then here.
import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SPECS = readdirSync(HERE).filter((f) => f.endsWith('.spec.js'))
  .map((file) => ({ file, source: readFileSync(join(HERE, file), 'utf8') }))

// mock_llm.SCRIPTS
const SCRIPTS = new Set([
  'ask-research', 'ask-anonymous', 'ask-sandbox', 'ask-check', 'ask-revise',
  'ask-revise-again', 'toolchain', 'marathon', 'slow', 'echo', 'edit',
  'newstory', 'charts', 'chart-cards', 'studio', 'studio-bad', 'studio-write',
])

/** What reaches the model or the API: the source with its commentary removed. */
function code(source) {
  return source.split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n')
}

/** Every script named in a spec. The mock takes the first word after the
 *  marker, lower-cased, so this does too. */
function scenarios(source) {
  return [...code(source).matchAll(/E2E-SCENARIO:\s*([A-Za-z0-9-]+)/g)]
    .map((m) => m[1].toLowerCase())
}

describe('scripted assistant turns', () => {
  it('the specs still send scripted turns — they have not moved out from under us', () => {
    const smoke = SPECS.find((s) => s.file === 'smoke.spec.js')
    assert.ok(smoke, 'smoke.spec.js is not next to this file')
    assert.ok(scenarios(smoke.source).length > 0,
      'no "E2E-SCENARIO: <name>" in smoke.spec.js — did the assistant tests move?')
  })

  it('every E2E-SCENARIO names a script the mock has', () => {
    const unknown = SPECS.flatMap(({ file, source }) =>
      scenarios(source).filter((name) => !SCRIPTS.has(name)).map((name) => `${file}: ${name}`))
    assert.deepEqual(unknown, [],
      `Script(s) the mock does not have: ${unknown.join(', ')}. It would answer `
      + `"no scenario requested" and the test would fail somewhere downstream. `
      + `Use a script from SCRIPTS in fontem-community-api `
      + `src/assistant/mock_llm.py, or add one there and mirror it here.`)
  })

  it('no spec selects a model but the scripted one', () => {
    // Every model_id a spec sends is the literal 'mock-e2e'. A variable is
    // refused too: that is how a restore to a real model used to be written.
    const chosen = SPECS.flatMap(({ file, source }) =>
      [...code(source).matchAll(/model_id:\s*([^\s,}]+)/g)].map((m) => `${file}: ${m[1]}`))
    assert.ok(chosen.length > 0, 'no spec selects a model — did the selection move?')
    const other = chosen.filter((c) => !c.endsWith(": 'mock-e2e'"))
    assert.deepEqual(other, [],
      `Spec(s) selecting something other than mock-e2e: ${other.join(', ')}. `
      + `A real model is paid per turn and would trip the shared account's `
      + `spending cap; the gate runs on the scripted model only.`)
  })
})
