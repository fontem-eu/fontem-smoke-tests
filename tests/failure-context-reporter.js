/**
 * Print each failed attempt's error context into the run's log.
 *
 * Playwright writes, per failed attempt, an error-context.md: the error and
 * a snapshot of the page at the moment it failed. The gate deletes the e2e
 * Job when it ends, and that file with it, so a test that failed once and
 * passed on retry left only "Test timeout of 60000ms exceeded" behind —
 * RESET-05 in promote 23665 could not be traced to a step. ARTICLE-1's
 * Cypher timeout was only found because its pod was still running.
 * The log is what the workflow keeps.
 */
import fs from 'node:fs'

/** Enough for the error and the page around it; a full snapshot can run to
 *  thousands of lines. */
const MAX_LINES = 150

export default class FailureContextReporter {
  onTestEnd(test, result) {
    if (result.status === 'passed' || result.status === 'skipped') return
    const context = result.attachments.find((a) => a.name === 'error-context' && a.path)
    if (!context) return
    let text
    try {
      text = fs.readFileSync(context.path, 'utf8')
    } catch {
      return
    }
    const lines = text.split('\n')
    const title = test.titlePath().filter(Boolean).slice(1).join(' › ')
    console.log(`\n----- failure context: ${title} (attempt ${result.retry + 1}) -----`)
    console.log(lines.slice(0, MAX_LINES).join('\n'))
    if (lines.length > MAX_LINES) console.log(`… ${lines.length - MAX_LINES} more lines`)
    console.log('----- end of failure context -----')
  }

  printsToStdio() {
    return false
  }
}
