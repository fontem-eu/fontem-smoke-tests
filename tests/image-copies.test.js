// Every root-level module the suite's entry points import must be copied
// into the image. The Dockerfile copies root files by name; sweep-leftovers.js
// was imported by global-setup.js and not copied, and the gate died before
// its first test (promote 23527, 2026-10-29). A unit run never sees that:
// the repo has the file, only the image lacks it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8')

function copiedRootFiles() {
  const files = new Set()
  for (const line of read('Dockerfile').split('\n')) {
    const m = line.match(/^COPY\s+(?!--)(.+)\s+\S+$/)
    if (!m) continue
    for (const src of m[1].split(/\s+/)) if (!src.includes('/')) files.add(src)
  }
  return files
}

function rootImports(file) {
  return [...read(file).matchAll(/^import\s.*from\s+'\.\/([^'/]+)'/gm)].map((m) => m[1])
}

test('the image carries every root module its entry points import', () => {
  const copied = copiedRootFiles()
  for (const entry of ['global-setup.js', 'playwright.config.js']) {
    assert.ok(copied.has(entry), `${entry} is not copied into the image`)
    for (const dep of rootImports(entry)) {
      assert.ok(copied.has(dep), `${entry} imports ./${dep}, which the Dockerfile does not copy`)
    }
  }
})
