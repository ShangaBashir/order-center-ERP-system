// UI actions on the ERP screens (selectors are based on visible text/titles, not ids).
const { expect } = require('@playwright/test');

const txForm = page => page.locator('form', { has: page.getByRole('button', { name: /Post to Ledger|Update Entry/ }) });
const transferForm = page => page.locator('form', { has: page.getByRole('button', { name: /Execute Transfer/ }) });

// Since Dec 2026 every NEW money movement opens "Account Reconfirmation": pick the account(s) again,
// Continue, then Confirm & Post. Older builds have no such step (then this does nothing).
async function reconfirm(page, { account, to } = {}) {
  const modal = page.getByTestId('account-reconfirm-modal');
  try { await modal.waitFor({ state: 'visible', timeout: 4000 }); } catch { return false; }
  if (to) {
    await modal.getByTestId(`reconfirm-account-source-${account}`).click();
    await modal.getByTestId(`reconfirm-account-dest-${to}`).click();
  } else if (account) {
    await modal.getByTestId(`reconfirm-account-primary-${account}`).click();
  }
  await modal.getByTestId('reconfirm-continue-btn').click();
  await modal.getByTestId('reconfirm-post-btn').click();
  await expect(modal).toHaveCount(0);
  return true;
}

async function goOverview(page) {
  const b = page.locator('button:visible', { hasText: /Treasury Overview/ });
  if (await b.count()) await b.first().click();
}

// type: 'income' | 'expense' | 'withdrawal'
async function addTx(page, { type, amount, account, memo }) {
  await goOverview(page);
  if (type === 'withdrawal') {
    await page.locator('button[title="Log partner drawing for Sarwar"]:visible').first().click();
  } else {
    await page.locator('button:visible', { hasText: /^\s*New Transaction\s*$/ }).first().click();
    await txForm(page).getByRole('button', { name: type === 'income' ? /^\s*Income\s*$/ : /^\s*Expense\s*$/ }).click();
  }
  const f = txForm(page);
  await f.getByPlaceholder('e.g. 500000').fill(String(amount));
  await f.locator('select:has(option[value="fib"])').first().selectOption(account);
  await f.getByPlaceholder(/Specify customer/).fill(memo);
  await f.getByRole('button', { name: /Post to Ledger/ }).click();
  await reconfirm(page, { account });
  await expect(f).toHaveCount(0);
}

async function openTransfer(page) {
  await goOverview(page);
  await page.locator('button:visible', { hasText: /Transfer Between Accounts/ }).first().click();
  return transferForm(page);
}

async function fillTransfer(page, { amount, from, to, memo }) {
  const f = await openTransfer(page);
  const sel = f.locator('select:has(option[value="cash"])');
  await sel.nth(0).selectOption(from);
  if (to) await sel.nth(1).selectOption(to);
  await f.getByPlaceholder('e.g. 1000000').fill(String(amount));
  if (memo) await f.locator('input[type=text]').last().fill(memo);
  return f;
}

async function findInLedger(page, memo) {
  await page.locator('button:visible', { hasText: /^\s*Transactions \(/ }).first().click();
  await page.getByPlaceholder(/Search ledger/).fill(memo);
  // the ledger does not print the memo; the search narrows the list to the one matching row
  await expect(page.getByText(/matching transaction records:\s*1\b/i).first()).toBeVisible();
}

async function editTxAmount(page, memo, newAmount) {
  await findInLedger(page, memo);
  await page.locator('button[title="Edit"]:visible, button:visible:text-is("Edit")').first().click();
  const f = txForm(page);
  await f.getByPlaceholder('e.g. 500000').fill(String(newAmount));
  await f.getByRole('button', { name: /Update Entry/ }).click();
  await expect(f).toHaveCount(0);
}

async function deleteTx(page, memo) {
  await findInLedger(page, memo);
  await page.locator('button[title="Delete"]:visible, button:visible:text-is("Delete")').first().click();
  await page.locator('.fixed button:visible', { hasText: /^\s*Delete\s*$/ }).last().click();
  await expect(page.getByText(/Transaction removed/).first()).toBeVisible();
}

module.exports = { reconfirm, txForm, transferForm, goOverview, addTx, openTransfer, fillTransfer, findInLedger, editTxAmount, deleteTx };

// ---------- loans ----------
const loanForm = page => page.locator('form', { has: page.getByRole('button', { name: /Record Loan|Update Loan|Not Enough Money/ }) });
const repayForm = page => page.locator('form', { has: page.getByRole('button', { name: /Confirm (Repayment|Full Settlement)/ }) });

async function addLoan(page, { direction, amount, account, memo }) {
  await goOverview(page);
  await page.locator('button[title="Record Partner Loan"]:visible').first().click();
  const f = loanForm(page);
  await f.getByRole('button', { name: direction === 'borrowed' ? /Company Takes Loan/ : /Company Gives Loan/ }).click();
  await f.getByPlaceholder('e.g. 500000').fill(String(amount));
  await f.locator('select:has(option[value="fib"])').first().selectOption(account);
  await f.getByPlaceholder('Optional notes...').fill(memo);
  await f.getByRole('button', { name: /Record Loan/ }).click();
  await reconfirm(page, { account });
  await expect(f).toHaveCount(0);
}

async function loanRow(page, memo) {
  await page.locator('button:visible', { hasText: /Partners & Equity|^\s*Partners\s*$/ }).first().click();
  const row = page.locator('div:visible', { hasText: memo }).filter({ has: page.locator('button[title="Delete Loan"]') }).last();
  await expect(row).toBeVisible();
  return row;
}

async function openRepay(page, memo) {
  const row = await loanRow(page, memo);
  await row.locator('button[title="Pay back or collect this loan"]').click();
  return repayForm(page);
}

async function repay(page, memo, { amount, account } = {}) {
  const f = await openRepay(page, memo);
  if (amount !== undefined) await f.getByPlaceholder('Type amount...').fill(String(amount));
  if (account) await f.locator('select:has(option[value="fib"])').first().selectOption(account);
  await f.getByRole('button', { name: /Confirm (Repayment|Full Settlement)/ }).click();
  await reconfirm(page, { account: account || 'cash' });
  return f;
}

async function editLoanAmount(page, memo, amount) {
  const row = await loanRow(page, memo);
  await row.locator('button[title="Edit Loan"]').click();
  const f = loanForm(page);
  await f.getByPlaceholder('e.g. 500000').fill(String(amount));
  await f.getByRole('button', { name: /Update Loan/ }).click();
  await expect(f).toHaveCount(0);
}

async function deleteLoan(page, memo) {
  const row = await loanRow(page, memo);
  await row.locator('button[title="Delete Loan"]').click();
  await page.locator('.fixed button:visible', { hasText: /^\s*Delete\s*$/ }).last().click();
  await expect(page.getByText(/Loan record removed/).first()).toBeVisible();
}

Object.assign(module.exports, { loanForm, repayForm, addLoan, loanRow, openRepay, repay, editLoanAmount, deleteLoan });
