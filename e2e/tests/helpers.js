// Shared helpers for the Order Center ERP e2e suite.
// Everything here talks to the THROWAWAY server started by e2e/run.sh and reads its THROWAWAY DB copy.
const base = require('@playwright/test');
const { expect } = base;

const BASE_URL = process.env.BASE_URL || '';
if (/ordercenteriq\.com/i.test(BASE_URL)) throw new Error('REFUSED: production URL');
const DB_FILE = process.env.E2E_DB_FILE;
if (!DB_FILE || /ordercenteriq/i.test(DB_FILE)) throw new Error('E2E_DB_FILE missing; start with e2e/run.sh');

const ADMIN = { username: process.env.E2E_ADMIN_USER, password: process.env.E2E_ADMIN_PASS };
const USER = { username: process.env.E2E_USER_USER, password: process.env.E2E_USER_PASS };
const ACCOUNTS = ['fib', 'cihan', 'qi', 'hyperpost', 'cash'];
// Current pages send this header on every write; older servers ignore it.
const CLIENT_HEADERS = { 'X-ERP-Client': '2', 'Content-Type': 'application/json' };

// Console noise that the app always prints (CDN builds). Everything else fails the test.
const ALLOWED_CONSOLE = [
  /cdn\.tailwindcss\.com should not be used in production/,
  /in-browser Babel transformer/,
  // The in-browser Babel note for scripts over 500 KB (public/index.html grew past it in Dec 2026)
  /\[BABEL\] Note: The code generator has deoptimised the styling/,
];

// ---------- DB (read-only) ----------
function withDb(fn) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}
const q = (sql, ...args) => withDb(db => db.prepare(sql).all(...args));
const q1 = (sql, ...args) => withDb(db => db.prepare(sql).get(...args));

// Independent balance calculation straight from the DB rows:
// opening balance + income - expense - withdrawal - transfer out + transfer in.
// IQD rows count `amount`; USD rows count `amount_iqd` (or amount * exchange_rate when it is missing).
function dbBalances() {
  return withDb(db => {
    const bal = Object.fromEntries(ACCOUNTS.map(a => [a, 0]));
    for (const r of db.prepare('SELECT account_id, amount FROM opening_balances').all()) {
      bal[r.account_id] = (bal[r.account_id] || 0) + (Number(r.amount) || 0);
    }
    for (const t of db.prepare('SELECT * FROM transactions').all()) {
      const iqd = t.currency === 'USD'
        ? (t.amount_iqd !== null && t.amount_iqd !== undefined ? Number(t.amount_iqd) : Number(t.amount) * (Number(t.exchange_rate) || 1500))
        : Number(t.amount);
      if (t.type === 'income') bal[t.account_id] += iqd;
      else if (t.type === 'expense' || t.type === 'withdrawal') bal[t.account_id] -= iqd;
      else if (t.type === 'transfer') {
        bal[t.account_id] -= iqd;
        if (t.to_account_id) bal[t.to_account_id] = (bal[t.to_account_id] || 0) + iqd;
      }
    }
    return Object.fromEntries(ACCOUNTS.map(a => [a, Math.round(bal[a])]));
  });
}

function dbCounts() {
  return withDb(db => {
    const c = t => db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;
    return { transactions: c('transactions'), loans: c('loans'), loan_repayments: c('loan_repayments') };
  });
}

// ---------- console guard fixture ----------
const test = base.test.extend({
  // API calls from the tests go straight to the throwaway server on 127.0.0.1.
  request: async ({ playwright }, use) => {
    const ctx = await playwright.request.newContext({ baseURL: BASE_URL });
    await use(ctx);
    await ctx.dispose();
  },
  page: async ({ page }, use, testInfo) => {
    const problems = [];
    page.allowConsole = []; // tests may push RegExps for errors they expect (e.g. a refused 4xx call)
    page.on('console', m => {
      if (m.type() !== 'error') return;
      const text = m.text();
      if (ALLOWED_CONSOLE.some(r => r.test(text))) return;
      if (page.allowConsole.some(r => r.test(text))) return;
      problems.push(`console.error: ${text}`);
    });
    page.on('pageerror', e => problems.push(`pageerror: ${e.message}`));
    await use(page);
    if (problems.length) {
      testInfo.annotations.push({ type: 'console-errors', description: problems.join('\n') });
      throw new Error('Unexpected console errors:\n' + problems.join('\n'));
    }
  },
});

// ---------- UI helpers ----------
async function login(page, who = ADMIN) {
  await page.goto('/');
  await page.locator('input[type=text]').first().fill(who.username);
  await page.locator('input[type=password]').first().fill(who.password);
  await page.getByRole('button', { name: /Sign In to Dashboard/i }).click();
  await expect(page.getByRole('button', { name: /Treasury Overview|Overview/ }).first()).toBeVisible();
}

function parseIQD(text) {
  const n = Number(String(text).replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(n)) throw new Error(`Cannot read amount from "${text}"`);
  return n;
}

// The 5 account cards on the Treasury Overview, in ACCOUNTS order.
async function screenBalances(page) {
  const overview = page.getByRole('button', { name: /Treasury Overview/ });
  if (await overview.isVisible().catch(() => false)) await overview.click();
  const grid = page.locator('div.grid', { has: page.getByText('View ledger', { exact: false }) }).last();
  const amounts = grid.locator(':scope > div .text-xl');
  await expect(amounts).toHaveCount(5);
  const texts = await amounts.allInnerTexts();
  return Object.fromEntries(ACCOUNTS.map((a, i) => [a, parseIQD(texts[i])]));
}

// Waits until the 5 cards on screen equal the independent DB calculation, then returns them.
async function expectScreenMatchesDb(page, note = '') {
  let last = { screen: null, db: null };
  await expect.poll(async () => {
    last = { screen: await screenBalances(page).catch(e => 'unreadable: ' + e.message.split('\n')[0]), db: dbBalances() };
    return JSON.stringify(last.screen) === JSON.stringify(last.db);
  }, { message: `screen cards vs DB ${note}`, timeout: 15_000 }).toBe(true).catch(() => {
    throw new Error(`Screen balances differ from DB ${note}\nscreen: ${JSON.stringify(last.screen)}\ndb:     ${JSON.stringify(last.db)}`);
  });
  return last.db;
}

// ---------- API helpers ----------
async function apiLogin(request, who = ADMIN) {
  const res = await request.post('/api/auth/login', { data: who });
  expect(res.status(), 'login status').toBe(200);
  return (await res.json()).token;
}
function auth(token) { return { ...CLIENT_HEADERS, Authorization: `Bearer ${token}` }; }

function nowLocal() {
  const d = new Date(); d.setSeconds(0, 0);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
// RUN_ID is fixed for the whole run, so tags survive a worker restart after a failed test.
const RUN_ID = process.env.E2E_RUN_ID || 'local';
const tag = (s) => `E2E-${s}-${RUN_ID}`;

module.exports = {
  test, expect, ADMIN, USER, ACCOUNTS, CLIENT_HEADERS,
  q, q1, dbBalances, dbCounts, login, screenBalances, expectScreenMatchesDb,
  apiLogin, auth, nowLocal, tag, parseIQD,
};
