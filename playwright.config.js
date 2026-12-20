import { defineConfig, devices } from '@playwright/test'

// Default to TESTING, never production. e2e is a promotion gate: it
// runs against testing (before staging) and against staging (before
// prod), and is not run against prod at all. The old default was the
// prod host, so a bare `npx playwright test` — the command the README
// documented — drove a logging-in suite straight at the live site.
const BASE_URL = process.env.BASE_URL || 'https://fontem.testing.void42.internal'

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,        // serial — tests share auth state
  workers: 1,
  retries: 1,
  timeout: 60_000,
  // One API login at suite start, saved as storageState, reused by every
  // test. Avoids hitting the /auth/login 5/min rate limit when many tests
  // each do a UI login. See global-setup.js for details.
  globalSetup: './global-setup.js',
  reporter: [
    ['list'],
    ['junit', { outputFile: 'test-results/results.xml' }],
    ['json',  { outputFile: 'test-results/results.json' }],
    // A failed attempt's page snapshot, into the log the gate keeps
    // (the Job and its test-results are deleted when the gate ends).
    ['./tests/failure-context-reporter.js'],
  ],
  use: {
    baseURL: BASE_URL,
    storageState: './auth.json',
    // Internal envs serve TLS signed by the void42 private CA (via Vault PKI).
    // Chromium doesn't trust it by default, so ignore cert errors only when
    // targeting *.void42.internal. Prod (gmr.void42.net) keeps full cert
    // validation against the public chain.
    ignoreHTTPSErrors: /\.void42\.internal(\/|$|:)/.test(BASE_URL),
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    // When PLAYWRIGHT_PROXY is set (the DAST runner pointing at the ZAP
    // container), funnel every browser request through it so ZAP gets to
    // passively scan the same traffic the smoke suite generates. Unset on
    // prod / dev runs — direct connections.
    ...(process.env.PLAYWRIGHT_PROXY
      ? { proxy: { server: process.env.PLAYWRIGHT_PROXY } }
      : {}),
  },
  projects: [
    {
      name: 'chromium',
      // Every spec that is not another project's. This used to be a list of
      // file names, and two specs (parliament, profile) were written after
      // it and never ran anywhere; the mobile project was not in the gate's
      // command either (found 2026-12-20). A new spec is now in the gate by
      // being in tests/.
      //
      // `seo` drives no browser at all: every assertion there goes through
      // request.get(), which is raw HTML with no JavaScript executed.
      testMatch: /\.spec\.js$/,
      testIgnore: /(?:mobile|extensions)\.spec\.js$/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      // The browser extension in real browsers. It starts its own: Chromium
      // with the extension loaded, and Firefox through geckodriver.
      name: 'extensions',
      testMatch: /extensions\.spec\.js$/,
    },
    {
      name: 'mobile-chromium',
      // Focused mobile suite. Smaller set of tests targeting the
      // 390 × 844 iPhone-13 viewport — most desktop assertions are
      // shape-equivalent on mobile, so we don't duplicate them
      // here. The mobile spec covers the things the desktop suite
      // CAN'T see: cookie-banner / chat-input overlap, mobile dropdown
      // nav, narrow contracts-cards rendering.
      testMatch: /mobile\.spec\.js$/,
      // The iPhone 13 viewport, touch and user agent, in Chromium. The
      // descriptor alone picks WebKit, which the gate image does not carry
      // (it installs Playwright's Chromium only), and this project was
      // always meant to be the Chromium one.
      use: { ...devices['iPhone 13'], defaultBrowserType: 'chromium', browserName: 'chromium' },
    },
  ],
})
