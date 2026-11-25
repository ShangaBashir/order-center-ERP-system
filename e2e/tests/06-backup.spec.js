const fs = require('fs');
const { test, expect, login, apiLogin, auth, dbCounts, dbBalances, expectScreenMatchesDb, q } = require('./helpers');

const snapshot = () => ({
  counts: dbCounts(),
  balances: dbBalances(),
  loans: q('SELECT id, amount, remaining_amount, status FROM loans ORDER BY id'),
  txSum: q('SELECT type, COUNT(*) n, ROUND(SUM(amount),2) s FROM transactions GROUP BY type ORDER BY type'),
});

async function openSettings(page) {
  await page.locator('button[title="Settings & Opening Balances"]:visible').first().click();
  await expect(page.getByText(/Backup All Data \(Download JSON\)/).first()).toBeVisible();
}

let backupPath;

test('backup download works and contains every record', async ({ page }, testInfo) => {
  await login(page);
  await openSettings(page);
  const [dl] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('button:visible', { hasText: /Backup All Data \(Download JSON\)/ }).first().click(),
  ]);
  backupPath = testInfo.outputPath('backup.json');
  await dl.saveAs(backupPath);
  fs.copyFileSync(backupPath, require('path').join(__dirname, '..', 'test-results', 'last-backup.json'));
  const raw = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  const b = raw.backup || raw;
  const c = dbCounts();
  expect(b.transactions.length).toBe(c.transactions);
  expect(b.loans.length).toBe(c.loans);
  expect((b.loanRepayments || []).length).toBe(c.loan_repayments);
});

test('restoring that same backup on screen gives identical counts and balances', async ({ page }) => {
  const file = require('path').join(__dirname, '..', 'test-results', 'last-backup.json');
  test.skip(!fs.existsSync(file), 'no backup from previous test');
  const before = snapshot();
  await login(page);
  await openSettings(page);
  await page.locator('input[type=file]').first().setInputFiles(file);
  await page.getByRole('button', { name: /Confirm & Restore/ }).click();
  await expect(page.getByRole('button', { name: /Confirm & Restore/ })).toHaveCount(0);
  await page.waitForTimeout(1000);
  expect(snapshot()).toEqual(before);
  await page.reload();
  const screen = await expectScreenMatchesDb(page, '(after restore)');
  expect(screen).toEqual(before.balances);
});

test('an empty restore is refused and leaves the data untouched', async ({ request }) => {
  const token = await apiLogin(request);
  const before = snapshot();
  const empty = { version: '2.5.0', system: 'Order Center ERP', transactions: [], loans: [], loanRepayments: [],
    openingBalances: { fib: 0, cihan: 0, qi: 0, hyperpost: 0, cash: 0 }, users: [] };
  const r = await request.post('/api/restore', { headers: auth(token), data: empty });
  const status = r.status();
  test.info().annotations.push({ type: 'empty-restore', description: `${status} ${(await r.text()).slice(0, 200)}` });
  const after = snapshot();
  if (status < 400) {
    // put the data back from the backup so the remaining tests still have it
    const file = require('path').join(__dirname, '..', 'test-results', 'last-backup.json');
    if (fs.existsSync(file)) await request.post('/api/restore', { headers: auth(token), data: JSON.parse(fs.readFileSync(file, 'utf8')) });
  }
  expect(status, 'empty restore must be refused').toBeGreaterThanOrEqual(400);
  expect(after).toEqual(before);
});
