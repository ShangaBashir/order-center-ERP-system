// Order Center ERP e2e config. Start the suite with e2e/run.sh (it starts a throwaway server).
const { defineConfig } = require('@playwright/test');

const BASE_URL = process.env.BASE_URL || '';
if (!BASE_URL) throw new Error('BASE_URL is not set. Start the suite with e2e/run.sh.');
if (/ordercenteriq\.com/i.test(BASE_URL)) throw new Error('REFUSED: the suite never runs against production (ordercenteriq.com).');
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(BASE_URL)) {
  throw new Error(`REFUSED: BASE_URL must be a local throwaway server, got ${BASE_URL}`);
}

// The page is opened on a non-localhost name that Chrome maps to 127.0.0.1. On "localhost"/"127.0.0.1"
// with a port other than 3000 the app sends backup/restore calls to http://localhost:3000 instead of
// its own server, so a plain localhost URL would test the wrong server. API calls from the tests
// themselves use BASE_URL (127.0.0.1) directly.
const port = new URL(BASE_URL).port;
const UI_HOST = 'erp-e2e.test';
const UI_URL = `http://${UI_HOST}:${port}`;
process.env.E2E_UI_URL = UI_URL;

const CHROME = process.env.E2E_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

module.exports = defineConfig({
  testDir: './tests',
  // All tests share one throwaway database, so they run one at a time in a fixed order.
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: [['list'], ['json', { outputFile: process.env.E2E_JSON || 'test-results/results.json' }]],
  use: {
    baseURL: UI_URL,
    headless: true,
    viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath: CHROME, args: [`--host-resolver-rules=MAP ${UI_HOST} 127.0.0.1`] },
    screenshot: 'only-on-failure',
    trace: 'off',
    actionTimeout: 15_000,
  },
});
