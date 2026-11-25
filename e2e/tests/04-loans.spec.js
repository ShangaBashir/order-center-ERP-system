const { test, expect, login, expectScreenMatchesDb, apiLogin, auth, nowLocal, tag, q, q1, dbCounts } = require('./helpers');
const ui = require('./ui');

const M = { borrowed: tag('loan-borrowed'), given: tag('loan-given'), small: tag('loan-small') };
const loanBy = memo => q1('SELECT * FROM loans WHERE notes = ?', memo);
const txOf = loan => loan && loan.tx_id ? q1('SELECT * FROM transactions WHERE id = ?', loan.tx_id) : undefined;

test('loan borrowed (company takes 300,000 into Cash) books the loan and raises Cash', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  await ui.addLoan(page, { direction: 'borrowed', amount: 300000, account: 'cash', memo: M.borrowed });
  await expect.poll(() => !!txOf(loanBy(M.borrowed))).toBe(true);
  const loan = loanBy(M.borrowed);
  expect([loan.direction, loan.amount, loan.remaining_amount, loan.account_id]).toEqual(['borrowed', 300000, 300000, 'cash']);
  const tx = txOf(loan);
  expect([tx.type, tx.amount, tx.account_id]).toEqual(['income', 300000, 'cash']);
  expect(q('SELECT id FROM loans WHERE notes = ?', M.borrowed).length, 'exactly one loan row').toBe(1);
  const after = await expectScreenMatchesDb(page, '(after borrowed loan)');
  expect(after.cash - before.cash).toBe(300000);
});

test('loan given (company gives 100,000 from Cash) books the loan and lowers Cash', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  await ui.addLoan(page, { direction: 'given', amount: 100000, account: 'cash', memo: M.given });
  await expect.poll(() => !!txOf(loanBy(M.given))).toBe(true);
  const loan = loanBy(M.given);
  expect([loan.direction, loan.amount, loan.remaining_amount]).toEqual(['given', 100000, 100000]);
  expect([txOf(loan).type, txOf(loan).amount]).toEqual(['withdrawal', 100000]);
  const after = await expectScreenMatchesDb(page, '(after given loan)');
  expect(before.cash - after.cash).toBe(100000);
});

test('partial repayment of the borrowed loan lowers remaining and Cash', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  const f = await ui.repay(page, M.borrowed, { amount: 100000, account: 'cash' });
  await expect(f).toHaveCount(0);
  const loan = loanBy(M.borrowed);
  await expect.poll(() => q('SELECT * FROM loan_repayments WHERE loan_id = ?', loan.id).length).toBe(1);
  await expect.poll(() => loanBy(M.borrowed).remaining_amount).toBe(200000);
  const rep = q1('SELECT * FROM loan_repayments WHERE loan_id = ?', loan.id);
  expect(rep.amount).toBe(100000);
  const rtx = rep.tx_id && q1('SELECT * FROM transactions WHERE id = ?', rep.tx_id);
  expect(rtx, 'repayment transaction exists').toBeTruthy();
  expect([rtx.type, rtx.amount, rtx.account_id]).toEqual(['expense', 100000, 'cash']);
  const after = await expectScreenMatchesDb(page, '(after partial repayment)');
  expect(before.cash - after.cash).toBe(100000);
});

test('over-repayment on screen is refused (nothing written)', async ({ page }) => {
  await login(page);
  const loan = loanBy(M.borrowed);
  const counts = dbCounts();
  const f = await ui.openRepay(page, M.borrowed);
  await f.getByPlaceholder('Type amount...').fill(String(loan.remaining_amount + 1));
  await f.getByRole('button', { name: /Confirm (Repayment|Full Settlement)/ }).click({ force: true, timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(800);
  await f.getByRole('button', { name: /^\s*Cancel\s*$/ }).click().catch(() => {});
  await expect(f).toHaveCount(0);
  expect(dbCounts()).toEqual(counts);
  expect(loanBy(M.borrowed).remaining_amount).toBe(loan.remaining_amount);
  await expectScreenMatchesDb(page);
});

test('over-repayment through the API is refused by the server', async ({ page, request }) => {
  page.allowConsole.push(/status of 4\d\d/);
  await login(page);
  // a separate small loan, so a wrongly accepted over-payment cannot spoil the other loan tests
  await ui.addLoan(page, { direction: 'borrowed', amount: 5000, account: 'cash', memo: M.small });
  await expect.poll(() => !!txOf(loanBy(M.small))).toBe(true);
  const loan = loanBy(M.small);
  const token = await apiLogin(request);
  const n = q('SELECT id FROM loan_repayments WHERE loan_id = ?', loan.id).length;
  const res = await request.post('/api/loan-repayments', { headers: auth(token), data: {
    loanId: loan.id, amount: 5001, accountId: 'cash', currency: 'IQD', personName: loan.person_name, partner: loan.partner, date: nowLocal() } });
  const status = res.status();
  test.info().annotations.push({ type: 'over-repay-api', description: `${status} ${await res.text()}` });
  expect(status, 'server must refuse a repayment larger than the remaining amount').toBeGreaterThanOrEqual(400);
  expect(q('SELECT id FROM loan_repayments WHERE loan_id = ?', loan.id).length).toBe(n);
  expect(loanBy(M.small).remaining_amount).toBe(5000);
});

test('full repayment of the given loan marks it paid and returns the money to Cash', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  const f = await ui.openRepay(page, M.given);
  await expect(f.getByPlaceholder('Type amount...')).toHaveValue('100000');
  await f.getByRole('button', { name: /Confirm Full Settlement/ }).click();
  await expect(f).toHaveCount(0);
  await expect.poll(() => loanBy(M.given).remaining_amount).toBe(0);
  expect(loanBy(M.given).status).toBe('paid');
  const after = await expectScreenMatchesDb(page, '(after full repayment)');
  expect(after.cash - before.cash).toBe(100000);
});

test('deleting a repayment restores the remaining amount and removes its transaction', async ({ page, request }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  const loan = loanBy(M.borrowed);
  const rep = q1('SELECT * FROM loan_repayments WHERE loan_id = ?', loan.id);
  const token = await apiLogin(request);
  const res = await request.delete(`/api/loan-repayments/${rep.id}`, { headers: auth(token) });
  expect(res.status(), await res.text()).toBe(200);
  expect(q1('SELECT id FROM loan_repayments WHERE id = ?', rep.id)).toBeFalsy();
  expect(loanBy(M.borrowed).remaining_amount).toBe(300000);
  expect(q1('SELECT id FROM transactions WHERE id = ?', rep.tx_id), 'repayment transaction removed').toBeFalsy();
  await page.reload();
  const after = await expectScreenMatchesDb(page, '(after deleting repayment)');
  expect(after.cash - before.cash).toBe(100000);
});

test('editing the loan amount updates the loan, its transaction and the balance', async ({ page }) => {
  await login(page);
  const before = await expectScreenMatchesDb(page);
  await ui.editLoanAmount(page, M.borrowed, 350000);
  await expect.poll(() => loanBy(M.borrowed).amount).toBe(350000);
  await expect.poll(() => txOf(loanBy(M.borrowed)).amount, 'linked transaction amount').toBe(350000);
  expect(loanBy(M.borrowed).remaining_amount).toBe(350000);
  await page.reload();
  const after = await expectScreenMatchesDb(page, '(after loan edit)');
  expect(after.cash - before.cash).toBe(50000);
});

test('deleting a loan removes the loan and its linked transactions', async ({ page }) => {
  await login(page);
  const loan = loanBy(M.borrowed);
  const before = await expectScreenMatchesDb(page);
  await ui.deleteLoan(page, M.borrowed);
  await expect.poll(() => loanBy(M.borrowed)).toBeFalsy();
  expect(q('SELECT id FROM loan_repayments WHERE loan_id = ?', loan.id).length).toBe(0);
  expect(q1('SELECT id FROM transactions WHERE id = ?', loan.tx_id), 'loan transaction removed').toBeFalsy();
  await page.reload();
  const after = await expectScreenMatchesDb(page, '(after loan delete)');
  expect(before.cash - after.cash, 'cash drops by the loan amount').toBe(350000);
});
