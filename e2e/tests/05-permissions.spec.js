// The 'user' role must not be able to create, edit or delete money, neither on screen nor through the API.
const { test, expect, ADMIN, USER, login, apiLogin, auth, nowLocal, tag, q1, dbCounts, dbBalances } = require('./helpers');

async function adminTx(request) {
  const token = await apiLogin(request, ADMIN);
  const notes = tag('perm-target-' + Math.random().toString(36).slice(2, 7));
  const r = await request.post('/api/transactions', { headers: auth(token), data: {
    type: 'income', accountId: 'fib', amount: 7007, currency: 'IQD', exchangeRate: 1500, amountIQD: 7007,
    category: 'General', partner: 'Wazham', notes, date: nowLocal() } });
  expect(r.status(), await r.text()).toBe(201);
  return q1('SELECT * FROM transactions WHERE notes = ?', notes);
}

test('user role: no money buttons on screen (new transaction, loan, edit, delete)', async ({ page }) => {
  await login(page, USER);
  await expect(page.locator('button:visible', { hasText: /Treasury Overview|Overview/ }).first()).toBeVisible();
  const visible = {};
  visible.newTransaction = await page.locator('button:visible', { hasText: /^\s*New Transaction\s*$/ }).count();
  visible.addLoan = await page.locator('button[title="Record Partner Loan"]:visible, button:visible:has-text("+ Add Loan")').count();
  visible.logDrawing = await page.locator('button:visible', { hasText: /Log Drawing/ }).count();
  await page.locator('button:visible', { hasText: /^\s*Transactions \(|^\s*Ledger\s*$/ }).first().click();
  visible.editTx = await page.locator('button[title="Edit"]:visible, button:visible:text-is("Edit")').count();
  visible.deleteTx = await page.locator('button[title="Delete"]:visible, button:visible:text-is("Delete")').count();
  test.info().annotations.push({ type: 'user-ui-buttons', description: JSON.stringify(visible) });
  expect(visible).toEqual({ newTransaction: 0, addLoan: 0, logDrawing: 0, editTx: 0, deleteTx: 0 });
});

test('user role API: create transaction is refused (403)', async ({ request }) => {
  const token = await apiLogin(request, USER);
  const n = dbCounts().transactions;
  const r = await request.post('/api/transactions', { headers: auth(token), data: {
    type: 'income', accountId: 'fib', amount: 1234, currency: 'IQD', category: 'General', partner: 'Staff', notes: tag('user-create'), date: nowLocal() } });
  test.info().annotations.push({ type: 'status', description: String(r.status()) });
  expect(r.status()).toBe(403);
  expect(dbCounts().transactions).toBe(n);
});

test('user role API: edit transaction is refused (403)', async ({ request }) => {
  const row = await adminTx(request);
  const token = await apiLogin(request, USER);
  const r = await request.put(`/api/transactions/${row.id}`, { headers: auth(token), data: {
    type: 'income', accountId: 'fib', amount: 9999999, currency: 'IQD', category: 'General', partner: 'Staff', notes: row.notes, date: row.date } });
  test.info().annotations.push({ type: 'status', description: String(r.status()) });
  expect(r.status()).toBe(403);
  expect(q1('SELECT amount FROM transactions WHERE id = ?', row.id).amount).toBe(7007);
});

test('user role API: delete transaction is refused (403)', async ({ request }) => {
  const row = await adminTx(request);
  const token = await apiLogin(request, USER);
  const r = await request.delete(`/api/transactions/${row.id}`, { headers: auth(token) });
  test.info().annotations.push({ type: 'status', description: String(r.status()) });
  expect(r.status()).toBe(403);
  expect(q1('SELECT id FROM transactions WHERE id = ?', row.id)).toBeTruthy();
});

test('user role API: create loan is refused (403)', async ({ request }) => {
  const token = await apiLogin(request, USER);
  const n = dbCounts();
  const r = await request.post('/api/loans', { headers: auth(token), data: {
    direction: 'borrowed', partner: 'Sarwar', personName: tag('user-loan'), amount: 1000, currency: 'IQD', accountId: 'cash',
    date: nowLocal(), allowAdditional: true, withTransaction: true } });
  test.info().annotations.push({ type: 'status', description: String(r.status()) });
  expect(r.status()).toBe(403);
  expect(dbCounts()).toEqual(n);
});

test('user role API: loan repayment and loan delete are refused (403)', async ({ request }) => {
  const token = await apiLogin(request, USER);
  const loan = q1('SELECT * FROM loans LIMIT 1');
  const loanId = loan ? loan.id : 'LN_does_not_exist_000';
  const n = dbCounts();
  const bal = dbBalances();
  const rep = await request.post('/api/loan-repayments', { headers: auth(token), data: {
    loanId, amount: 1, accountId: 'cash', currency: 'IQD', personName: 'x', partner: 'Staff', date: nowLocal() } });
  const del = await request.delete(`/api/loans/${loanId}`, { headers: auth(token) });
  test.info().annotations.push({ type: 'status', description: `repayment ${rep.status()}, loan delete ${del.status()}` });
  expect([rep.status(), del.status()]).toEqual([403, 403]);
  expect(dbCounts()).toEqual(n);
  expect(dbBalances()).toEqual(bal);
});
