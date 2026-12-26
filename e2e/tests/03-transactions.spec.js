const { test, expect, login, expectScreenMatchesDb, apiLogin, auth, nowLocal, tag, q1, dbCounts } = require('./helpers');
const ui = require('./ui');

const memo = { income: tag('income'), expense: tag('expense'), drawing: tag('drawing'), transfer: tag('transfer') };

test('income via the New Transaction screen raises the account on screen and in the DB', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page, '(before income)');
  await ui.addTx(page, { type: 'income', amount: 250017, account: 'fib', memo: memo.income });
  const row = q1('SELECT * FROM transactions WHERE notes = ?', memo.income);
  expect(row, 'income row in DB').toBeTruthy();
  expect([row.type, row.account_id, row.amount]).toEqual(['income', 'fib', 250017]);
  const after = await expectScreenMatchesDb(page, '(after income)');
  expect(after.fib - before.fib).toBe(250017);
  await page.reload();
  await expectScreenMatchesDb(page, '(after reload)');
});

test('expense lowers the account on screen and in the DB', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  await ui.addTx(page, { type: 'expense', amount: 50013, account: 'fib', memo: memo.expense });
  const row = q1('SELECT * FROM transactions WHERE notes = ?', memo.expense);
  expect([row.type, row.account_id, row.amount]).toEqual(['expense', 'fib', 50013]);
  const after = await expectScreenMatchesDb(page, '(after expense)');
  expect(before.fib - after.fib).toBe(50013);
});

test('partner withdrawal (Log Drawing) lowers the account', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  await ui.addTx(page, { type: 'withdrawal', amount: 10011, account: 'fib', memo: memo.drawing });
  const row = q1('SELECT * FROM transactions WHERE notes = ?', memo.drawing);
  expect([row.type, row.account_id, row.amount]).toEqual(['withdrawal', 'fib', 10011]);
  const after = await expectScreenMatchesDb(page, '(after withdrawal)');
  expect(before.fib - after.fib).toBe(10011);
});

test('transfer FIB -> Cash moves the money on screen and in the DB', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  const f = await ui.fillTransfer(page, { amount: 20019, from: 'fib', to: 'cash', memo: memo.transfer });
  await f.getByRole('button', { name: /Execute Transfer/ }).click();
  await ui.reconfirm(page, { account: 'fib', to: 'cash' });
  await expect(f).toHaveCount(0);
  const row = q1('SELECT * FROM transactions WHERE notes = ?', memo.transfer);
  expect([row.type, row.account_id, row.to_account_id, row.amount]).toEqual(['transfer', 'fib', 'cash', 20019]);
  const after = await expectScreenMatchesDb(page, '(after transfer)');
  expect(before.fib - after.fib).toBe(20019);
  expect(after.cash - before.cash).toBe(20019);
});

test('transfer to the same account is refused (screen offers no such option; API 400)', async ({ page, request }) => {
  await login(page);
  const f = await ui.openTransfer(page);
  const sel = f.locator('select:has(option[value="cash"])');
  await sel.nth(0).selectOption('fib');
  await expect(sel.nth(1).locator('option[value="fib"]')).toHaveCount(0);
  const token = await apiLogin(request);
  const n = dbCounts().transactions;
  const res = await request.post('/api/transactions', { headers: auth(token), data: {
    type: 'transfer', accountId: 'fib', toAccountId: 'fib', amount: 1000, currency: 'IQD', category: 'Internal Account Rebalance',
    partner: 'Wazham', notes: tag('self'), date: nowLocal() } });
  expect(res.status(), await res.text()).toBe(400);
  expect(dbCounts().transactions).toBe(n);
});

test('transfer over the balance is refused on screen and by the server', async ({ page, request }) => {
  await login(page);
  const bal = await expectScreenMatchesDb(page);
  const n = dbCounts().transactions;
  const f = await ui.fillTransfer(page, { amount: bal.qi + 1000, from: 'qi', to: 'cash', memo: tag('over') });
  await expect(f.getByText(/not enough money/i).first()).toBeVisible();
  await f.getByRole('button', { name: /Execute Transfer/ }).click({ force: true }).catch(() => {});
  await page.waitForTimeout(500);
  expect(dbCounts().transactions, 'no row written').toBe(n);
  const token = await apiLogin(request);
  const res = await request.post('/api/transactions', { headers: auth(token), data: {
    type: 'transfer', accountId: 'qi', toAccountId: 'cash', amount: bal.qi + 1000, currency: 'IQD', category: 'Internal Account Rebalance',
    partner: 'Wazham', notes: tag('over-api'), date: nowLocal() } });
  expect(res.status(), await res.text()).toBe(400);
  expect(dbCounts().transactions).toBe(n);
});

test('editing a transaction amount updates the balance on screen and in the DB', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  await ui.editTxAmount(page, memo.expense, 60013);
  const row = q1('SELECT * FROM transactions WHERE notes = ?', memo.expense);
  expect(row.amount).toBe(60013);
  await ui.goOverview(page);
  const after = await expectScreenMatchesDb(page, '(after edit)');
  expect(before.fib - after.fib).toBe(10000);
});

test('deleting a transaction removes it and restores the balance', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  await ui.deleteTx(page, memo.expense);
  await expect.poll(() => q1('SELECT id FROM transactions WHERE notes = ?', memo.expense)).toBeFalsy();
  await ui.goOverview(page);
  const after = await expectScreenMatchesDb(page, '(after delete)');
  expect(after.fib - before.fib).toBe(60013);
  await page.reload();
  await expectScreenMatchesDb(page, '(after reload)');
});
