const { test, expect, ACCOUNTS, login, screenBalances, dbBalances, expectScreenMatchesDb, apiLogin, auth, nowLocal, tag, q1 } = require('./helpers');

test('the 5 account cards equal balances computed independently from the DB rows', async ({ page }) => {
  await login(page);
  const bal = await expectScreenMatchesDb(page, '(right after login)');
  test.info().annotations.push({ type: 'balances', description: JSON.stringify(bal) });
});

test('server balance endpoint (if present) equals the screen', async ({ page, request }) => {
  const token = await apiLogin(request);
  const res = await request.get('/api/balances/current', { headers: auth(token) });
  const ct = res.headers()['content-type'] || '';
  test.skip(res.status() === 404 || !ct.includes('json'), 'no /api/balances/current on this version');
  expect(res.status()).toBe(200);
  const body = await res.json();
  const srv = body.balances || body;
  await login(page);
  const screen = await screenBalances(page);
  for (const a of ACCOUNTS) expect(Math.round(Number(srv[a])), `server ${a}`).toBe(screen[a]);
});

test('server balance check: transferring exactly (on-screen balance - 1) is accepted', async ({ page, request }) => {
  const token = await apiLogin(request);
  await login(page);
  let screen = await expectScreenMatchesDb(page);
  if (Math.max(...Object.values(screen)) <= 1) {
    // fresh DB: put money in first
    const r = await request.post('/api/transactions', { headers: auth(token), data: {
      type: 'income', accountId: 'cash', amount: 1000000, currency: 'IQD', exchangeRate: 1500, amountIQD: 1000000,
      category: 'General', partner: 'Wazham', notes: tag('seed'), date: nowLocal() } });
    expect(r.status(), await r.text()).toBe(201);
    await page.reload();
    screen = await expectScreenMatchesDb(page);
  }
  const from = screen.cash > 1 ? 'cash' : Object.keys(screen).sort((a, b) => screen[b] - screen[a])[0];
  const to = from === 'fib' ? 'cihan' : 'fib';
  const amount = screen[from] - 1;
  const note = tag('max-transfer');
  const res = await request.post('/api/transactions', { headers: auth(token), data: {
    type: 'transfer', accountId: from, toAccountId: to, amount, currency: 'IQD', exchangeRate: 1500, amountIQD: amount,
    category: 'Internal Account Rebalance', partner: 'Wazham', notes: note, date: nowLocal() } });
  expect(res.status(), `transfer ${amount} from ${from}: ${await res.text()}`).toBe(201);
  const row = q1('SELECT * FROM transactions WHERE notes = ?', note);
  expect(row).toBeTruthy();
  await page.reload();
  const after = await expectScreenMatchesDb(page, '(after max transfer)');
  expect(after[from]).toBe(1);
  // undo, so later tests start from the original balances
  const del = await request.delete(`/api/transactions/${row.id}`, { headers: auth(token) });
  expect(del.status()).toBe(200);
  await page.reload();
  const back = await expectScreenMatchesDb(page, '(after undo)');
  expect(back[from]).toBe(screen[from]);
});
