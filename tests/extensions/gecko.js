/**
 * Real Firefox, driven over WebDriver through geckodriver.
 *
 * Playwright's Firefox cannot install extensions, and its Firefox is a patched
 * build besides, so the extension tests run the real one. This is the small
 * part of WebDriver they use, over fetch, rather than a dependency for it.
 */
import { spawn } from 'node:child_process'
import net from 'node:net'

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf'

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms) })

export class Gecko {
  /**
   * @param {object} opts
   * @param {string} opts.firefox     the Firefox binary
   * @param {string} opts.geckodriver the geckodriver binary
   * @param {string} [opts.proxy]     e.g. http://zap:8080, for the DAST scan
   */
  static async start({ firefox, geckodriver, proxy }) {
    const port = await freePort()
    // --allow-system-access: what lets a test press Firefox's own menu item.
    const proc = spawn(geckodriver, ['--port', String(port), '--allow-system-access'], { stdio: 'ignore' })
    const gecko = new Gecko(proc, `http://127.0.0.1:${port}`)
    try {
      for (let i = 0; i < 50; i += 1) {
        const up = await fetch(`${gecko.base}/status`).then((r) => r.ok, () => false)
        if (up) break
        await sleep(200)
      }
      const hostPort = proxy ? new URL(proxy).host : null
      const created = await gecko.call('POST', '/session', { capabilities: { alwaysMatch: {
        acceptInsecureCerts: true,
        ...(hostPort ? { proxy: { proxyType: 'manual', httpProxy: hostPort, sslProxy: hostPort } } : {}),
        'moz:firefoxOptions': { binary: firefox, args: ['-headless'] },
      } } })
      gecko.session = created.sessionId
      return gecko
    } catch (err) {
      proc.kill('SIGKILL')
      throw err
    }
  }

  constructor(proc, base) {
    this.proc = proc
    this.base = base
    this.session = null
  }

  async call(method, path, body) {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const { value } = await res.json()
    if (!res.ok) throw new Error(`${method} ${path}: ${value?.error}: ${value?.message}`)
    return value
  }

  s(path, body, method = 'POST') {
    return this.call(method, `/session/${this.session}${path}`, body)
  }

  /** Install for this session only: a temporary add-on, which needs no signature. */
  installAddon(path) { return this.s('/moz/addon/install', { path, temporary: true }) }

  goto(url) { return this.s('/url', { url }) }
  exec(script, ...args) { return this.s('/execute/sync', { script, args }) }

  /** Run in Firefox's own UI rather than in the page. */
  async inChrome(script, ...args) {
    await this.s('/moz/context', { context: 'chrome' })
    try {
      return await this.exec(script, ...args)
    } finally {
      await this.s('/moz/context', { context: 'content' })
    }
  }

  tabs() { return this.s('/window/handles', undefined, 'GET') }
  switchTo(handle) { return this.s('/window', { handle }) }
  url() { return this.s('/url', undefined, 'GET') }

  /** The element for a CSS selector, or null. */
  async find(css) {
    const res = await fetch(`${this.base}/session/${this.session}/element`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ using: 'css selector', value: css }),
    })
    if (res.status === 404) return null
    const { value } = await res.json()
    if (!res.ok) throw new Error(`find ${css}: ${value?.message}`)
    return value[ELEMENT]
  }

  type(element, text) { return this.s(`/element/${element}/value`, { text }) }

  /** A real right-click on an element, which is what opens the context menu. */
  rightClick(element) {
    return this.s('/actions', { actions: [{
      type: 'pointer',
      id: 'mouse',
      parameters: { pointerType: 'mouse' },
      actions: [
        { type: 'pointerMove', origin: { [ELEMENT]: element }, x: 0, y: 0 },
        { type: 'pointerDown', button: 2 },
        { type: 'pointerUp', button: 2 },
      ],
    }] })
  }

  /** Poll `check` until it returns something truthy, or fail saying `what`. */
  async until(what, check, timeoutMs = 20_000) {
    const end = Date.now() + timeoutMs
    let last
    while (Date.now() < end) {
      last = await check()
      if (last) return last
      await sleep(250)
    }
    throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
  }

  /** The tab opened since `before`, switched to. */
  async newTab(before) {
    const handle = await this.until('a new tab', async () => (await this.tabs()).find((h) => !before.includes(h)))
    await this.switchTo(handle)
    return handle
  }

  async quit() {
    try {
      if (this.session) await this.s('', undefined, 'DELETE')
    } catch { /* it is going away either way */ }
    this.proc.kill('SIGKILL')
  }
}
