/**
 * Order Center ERP — ISOLATED SANDBOX DATABASE
 *
 * STRICT PRODUCTION ISOLATION:
 * - Opens ONLY a dedicated sandbox SQLite database (data/sandbox/ordercenter_sandbox.db).
 * - NEVER imports db.js, NEVER opens data/ordercenter.db, NEVER imports whatsapp.js.
 * - Cannot read or write any live ERP ledger, treasury account, loan, or partner capital.
 */
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const sandboxDir = path.join(__dirname, 'data', 'sandbox');
if (!fs.existsSync(sandboxDir)) {
  fs.mkdirSync(sandboxDir, { recursive: true });
}

const configuredPath = process.env.ERP_SANDBOX_DB_PATH
  ? path.resolve(process.env.ERP_SANDBOX_DB_PATH)
  : path.join(sandboxDir, 'ordercenter_sandbox.db');

// Technical safeguard: refuse to start if pointed at the production database file
const prodDbPath = path.resolve(path.join(__dirname, 'data', 'ordercenter.db'));
if (path.resolve(configuredPath).toLowerCase() === prodDbPath.toLowerCase()) {
  throw new Error('FATAL: ERP sandbox database path must NEVER point to production ordercenter.db');
}

const sandboxDb = new DatabaseSync(configuredPath);
try {
  sandboxDb.exec('PRAGMA busy_timeout = 5000;');
  sandboxDb.exec('PRAGMA journal_mode = WAL;');
} catch (_) {}

const SANDBOX_ACCOUNTS = [
  { id: 'fib', name: 'FIB', fullName: 'FIB (First Iraqi Bank)' },
  { id: 'cihan', name: 'Cihan Bank', fullName: 'Cihan Bank' },
  { id: 'qi', name: 'Qi Card', fullName: 'Qi Card' },
  { id: 'hyperpost', name: 'Hyper Post', fullName: 'Hyper Post' },
  { id: 'cash', name: 'Cash Safe', fullName: 'Cash Safe' },
];

const VALID_ACCOUNT_IDS = SANDBOX_ACCOUNTS.map((a) => a.id);
const ACCOUNT_MAP = Object.fromEntries(SANDBOX_ACCOUNTS.map((a) => [a.id, a]));

// Initialize isolated sandbox tables
sandboxDb.exec(`
  CREATE TABLE IF NOT EXISTS sandbox_accounts (
    account_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    full_name TEXT NOT NULL,
    opening_balance_iqd REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sandbox_transactions (
    id TEXT PRIMARY KEY,
    external_payment_id TEXT UNIQUE NOT NULL,
    transaction_type TEXT NOT NULL,
    ledger_direction TEXT NOT NULL,
    account_id TEXT NOT NULL,
    customer_name TEXT NOT NULL DEFAULT '',
    invoice_id TEXT NOT NULL DEFAULT '',
    original_amount REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'USD',
    exchange_rate REAL NOT NULL DEFAULT 1500,
    amount_iqd REAL NOT NULL,
    balance_before_iqd REAL NOT NULL,
    balance_after_iqd REAL NOT NULL,
    notes TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Synced (Test)',
    created_by TEXT NOT NULL DEFAULT 'sandbox_admin',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sandbox_notification_previews (
    id TEXT PRIMARY KEY,
    tx_id TEXT NOT NULL,
    external_payment_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT 'TEST',
    channel TEXT NOT NULL DEFAULT 'WhatsApp (Disabled in Sandbox)',
    recipient TEXT NOT NULL DEFAULT '',
    message_preview TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sandbox_audit_log (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    external_payment_id TEXT DEFAULT '',
    tx_id TEXT DEFAULT '',
    account_id TEXT DEFAULT '',
    amount_iqd REAL DEFAULT 0,
    balance_before_iqd REAL,
    balance_after_iqd REAL,
    outcome TEXT NOT NULL,
    error_code TEXT DEFAULT '',
    error_message TEXT DEFAULT '',
    actor TEXT NOT NULL DEFAULT 'sandbox_admin',
    created_at TEXT NOT NULL
  );
`);

function seedAccountsIfNeeded() {
  const nowIso = new Date().toISOString();
  const upsert = sandboxDb.prepare(`
    INSERT OR IGNORE INTO sandbox_accounts (account_id, display_name, full_name, opening_balance_iqd, updated_at)
    VALUES (?, ?, ?, 0, ?)
  `);
  for (const acc of SANDBOX_ACCOUNTS) {
    upsert.run(acc.id, acc.name, acc.fullName, nowIso);
  }
}
seedAccountsIfNeeded();

class SandboxLedgerError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

function generateSandboxId(prefix = 'SBX-TX') {
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${ts}-${rnd}`;
}

let txDepth = 0;
function atomic(fn) {
  if (txDepth > 0) return fn();
  sandboxDb.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const res = fn();
    sandboxDb.exec('COMMIT');
    return res;
  } catch (err) {
    try {
      sandboxDb.exec('ROLLBACK');
    } catch (_) {}
    throw err;
  } finally {
    txDepth--;
  }
}

function getSandboxAccountBalanceIqd(accountId) {
  const acc = sandboxDb
    .prepare('SELECT opening_balance_iqd FROM sandbox_accounts WHERE account_id = ?')
    .get(accountId);
  let bal = acc ? Number(acc.opening_balance_iqd) || 0 : 0;
  const rows = sandboxDb
    .prepare('SELECT ledger_direction, amount_iqd FROM sandbox_transactions WHERE account_id = ?')
    .all(accountId);
  for (const row of rows) {
    const v = Number(row.amount_iqd) || 0;
    if (row.ledger_direction === 'income') bal += v;
    else if (row.ledger_direction === 'expense') bal -= v;
  }
  return Math.round(bal);
}

function getAllSandboxAccountsWithBalances() {
  const accounts = sandboxDb
    .prepare('SELECT account_id, display_name, full_name, opening_balance_iqd, updated_at FROM sandbox_accounts')
    .all();

  const orderIdx = Object.fromEntries(SANDBOX_ACCOUNTS.map((a, i) => [a.id, i]));
  return accounts
    .sort((a, b) => (orderIdx[a.account_id] ?? 99) - (orderIdx[b.account_id] ?? 99))
    .map((a) => ({
      accountId: a.account_id,
      name: a.display_name,
      fullName: a.full_name,
      openingBalanceIqd: Math.round(Number(a.opening_balance_iqd) || 0),
      balanceIqd: getSandboxAccountBalanceIqd(a.account_id),
      currency: 'IQD',
      environment: 'TEST_SANDBOX',
      updatedAt: a.updated_at,
    }));
}

function getAllSandboxBalancesMap() {
  const map = {};
  for (const a of getAllSandboxAccountsWithBalances()) {
    map[a.accountId] = a.balanceIqd;
  }
  return map;
}

function formatTxRow(row) {
  if (!row) return null;
  const acc = ACCOUNT_MAP[row.account_id];
  return {
    erpTransactionId: row.id,
    externalPaymentId: row.external_payment_id,
    transactionType: row.transaction_type,
    ledgerDirection: row.ledger_direction,
    accountId: row.account_id,
    accountName: acc ? acc.name : row.account_id,
    customerName: row.customer_name,
    invoiceId: row.invoice_id,
    originalAmount: Number(row.original_amount),
    currency: row.currency,
    exchangeRate: Number(row.exchange_rate),
    amountIqd: Math.round(Number(row.amount_iqd)),
    signedAmountIqd:
      row.ledger_direction === 'expense'
        ? -Math.round(Number(row.amount_iqd))
        : Math.round(Number(row.amount_iqd)),
    balanceBeforeIqd: Math.round(Number(row.balance_before_iqd)),
    balanceAfterIqd: Math.round(Number(row.balance_after_iqd)),
    notes: row.notes || '',
    status: row.status,
    createdBy: row.created_by,
    createdAt: row.created_at,
    environment: 'TEST_SANDBOX',
  };
}

function writeAudit(entry) {
  sandboxDb
    .prepare(`
      INSERT INTO sandbox_audit_log (
        id, event_type, external_payment_id, tx_id, account_id, amount_iqd,
        balance_before_iqd, balance_after_iqd, outcome, error_code, error_message, actor, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      generateSandboxId('SBX-AUD'),
      entry.eventType,
      entry.externalPaymentId || '',
      entry.txId || '',
      entry.accountId || '',
      Math.round(Number(entry.amountIqd) || 0),
      entry.balanceBeforeIqd !== undefined ? Math.round(Number(entry.balanceBeforeIqd)) : null,
      entry.balanceAfterIqd !== undefined ? Math.round(Number(entry.balanceAfterIqd)) : null,
      entry.outcome,
      entry.errorCode || '',
      entry.errorMessage || '',
      entry.actor || 'sandbox_admin',
      new Date().toISOString()
    );
}

function buildTestNotificationPreview(tx) {
  const isRefund = tx.ledgerDirection === 'expense';
  const sign = isRefund ? '-' : '+';
  const typeLabel =
    tx.transactionType === 'advance_payment'
      ? 'Advance Payment'
      : tx.transactionType === 'partial_payment'
        ? 'Partial Payment'
        : tx.transactionType === 'customer_refund'
          ? 'Customer Refund'
          : 'Payment';
  return [
    '[TEST — SANDBOX NOTIFICATION PREVIEW — NOT SENT]',
    `Order Center ERP (TEST MODE) | ${typeLabel}`,
    `Invoice: ${tx.invoiceId}`,
    `Customer: ${tx.customerName}`,
    `Amount: ${tx.originalAmount} ${tx.currency} (Rate: ${tx.exchangeRate.toLocaleString('en-US')} IQD)`,
    `Sandbox Ledger Movement: ${sign}${tx.amountIqd.toLocaleString('en-US')} IQD`,
    `Sandbox Account: ${tx.accountName}`,
    `Sandbox Balance: ${tx.balanceBeforeIqd.toLocaleString('en-US')} IQD -> ${tx.balanceAfterIqd.toLocaleString('en-US')} IQD`,
    `Sandbox ERP TX ID: ${tx.erpTransactionId}`,
  ].join('\n');
}

function syncSandboxTransaction(payload) {
  const externalPaymentId = String(payload.externalPaymentId || '').trim();
  const transactionType = String(payload.transactionType || '').trim();
  const accountId = String(payload.accountId || '').trim().toLowerCase();
  const invoiceId = String(payload.invoiceId || '').trim();
  const customerName = String(payload.customerName || 'Test Customer').trim();
  const currency = String(payload.currency || 'USD').trim().toUpperCase() === 'IQD' ? 'IQD' : 'USD';
  const originalAmount = Number(payload.originalAmount);
  const exchangeRate = Number(payload.exchangeRate || 1500);
  const notes = String(payload.notes || '').trim();
  const actor = String(payload.initiatedBy || 'sandbox_admin').trim();

  if (!externalPaymentId) {
    throw new SandboxLedgerError('externalPaymentId is required for idempotent synchronization.', 400, {
      code: 'MISSING_PAYMENT_ID',
    });
  }

  const allowedTypes = ['advance_payment', 'partial_payment', 'full_payment', 'customer_refund'];
  if (!allowedTypes.includes(transactionType)) {
    throw new SandboxLedgerError(`Invalid transactionType "${transactionType}".`, 400, {
      code: 'INVALID_TRANSACTION_TYPE',
    });
  }

  if (!VALID_ACCOUNT_IDS.includes(accountId)) {
    throw new SandboxLedgerError(
      'Manual ERP account selection is required. Valid sandbox accounts: FIB, Cihan Bank, Qi Card, Hyper Post, Cash Safe.',
      400,
      { code: 'INVALID_ACCOUNT' }
    );
  }

  if (!Number.isFinite(originalAmount) || originalAmount <= 0) {
    throw new SandboxLedgerError('Transaction amount must be a positive number.', 400, {
      code: 'INVALID_AMOUNT',
    });
  }

  if (currency === 'USD' && (!Number.isFinite(exchangeRate) || exchangeRate <= 0)) {
    throw new SandboxLedgerError('Valid USD/IQD exchange rate is required.', 400, {
      code: 'INVALID_EXCHANGE_RATE',
    });
  }

  const normalizedOriginal =
    currency === 'USD' ? Math.round(originalAmount * 100) / 100 : Math.round(originalAmount);
  const amountIqd =
    currency === 'USD' ? Math.round(normalizedOriginal * exchangeRate) : Math.round(normalizedOriginal);
  const ledgerDirection = transactionType === 'customer_refund' ? 'expense' : 'income';

  return atomic(() => {
    // 1. Duplicate prevention: check external_payment_id inside write lock
    const existingRow = sandboxDb
      .prepare('SELECT * FROM sandbox_transactions WHERE external_payment_id = ?')
      .get(externalPaymentId);

    if (existingRow) {
      const existingTx = formatTxRow(existingRow);
      const existingPreview = sandboxDb
        .prepare('SELECT * FROM sandbox_notification_previews WHERE external_payment_id = ? LIMIT 1')
        .get(externalPaymentId);
      writeAudit({
        eventType: transactionType,
        externalPaymentId,
        txId: existingTx.erpTransactionId,
        accountId: existingTx.accountId,
        amountIqd: existingTx.amountIqd,
        balanceBeforeIqd: existingTx.balanceBeforeIqd,
        balanceAfterIqd: existingTx.balanceAfterIqd,
        outcome: 'DUPLICATE_RETURNED_ORIGINAL',
        actor,
      });
      return {
        ok: true,
        duplicate: true,
        syncStatus: 'Synced (Test)',
        message: `Duplicate prevented: payment "${externalPaymentId}" was already synced as ${existingTx.erpTransactionId}. Returning original result without changing balance.`,
        transaction: existingTx,
        balances: getAllSandboxBalancesMap(),
        accounts: getAllSandboxAccountsWithBalances(),
        notificationPreview: existingPreview
          ? {
              id: existingPreview.id,
              txId: existingPreview.tx_id,
              externalPaymentId: existingPreview.external_payment_id,
              label: existingPreview.label,
              channel: existingPreview.channel,
              recipient: existingPreview.recipient,
              messagePreview: existingPreview.message_preview,
              createdAt: existingPreview.created_at,
            }
          : null,
      };
    }

    // 2. Compute current sandbox account balance inside write lock
    const balanceBeforeIqd = getSandboxAccountBalanceIqd(accountId);
    const accInfo = ACCOUNT_MAP[accountId];

    // 3. Strict Insufficient Balance Protection for outgoing refunds
    if (ledgerDirection === 'expense' && amountIqd > balanceBeforeIqd) {
      const shortfallIqd = Math.max(0, amountIqd - balanceBeforeIqd);
      const errMsg = `Insufficient Sandbox Account Balance: ${accInfo.name} has ${balanceBeforeIqd.toLocaleString('en-US')} IQD available, requested refund is ${amountIqd.toLocaleString('en-US')} IQD (shortfall: ${shortfallIqd.toLocaleString('en-US')} IQD). Negative balances are blocked.`;
      writeAudit({
        eventType: transactionType,
        externalPaymentId,
        accountId,
        amountIqd,
        balanceBeforeIqd,
        balanceAfterIqd: balanceBeforeIqd,
        outcome: 'REJECTED_INSUFFICIENT_BALANCE',
        errorCode: 'INSUFFICIENT_BALANCE',
        errorMessage: errMsg,
        actor,
      });
      throw new SandboxLedgerError(errMsg, 400, {
        code: 'INSUFFICIENT_BALANCE',
        accountId,
        accountName: accInfo.name,
        availableBalanceIqd: balanceBeforeIqd,
        requestedAmountIqd: amountIqd,
        shortfallIqd,
      });
    }

    const balanceAfterIqd =
      ledgerDirection === 'income' ? balanceBeforeIqd + amountIqd : balanceBeforeIqd - amountIqd;

    const txId = generateSandboxId('SBX-TX');
    const createdAt = new Date().toISOString();

    sandboxDb
      .prepare(`
        INSERT INTO sandbox_transactions (
          id, external_payment_id, transaction_type, ledger_direction, account_id,
          customer_name, invoice_id, original_amount, currency, exchange_rate,
          amount_iqd, balance_before_iqd, balance_after_iqd, notes, status, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Synced (Test)', ?, ?)
      `)
      .run(
        txId,
        externalPaymentId,
        transactionType,
        ledgerDirection,
        accountId,
        customerName,
        invoiceId,
        normalizedOriginal,
        currency,
        exchangeRate,
        amountIqd,
        balanceBeforeIqd,
        balanceAfterIqd,
        notes,
        actor,
        createdAt
      );

    const createdRow = sandboxDb.prepare('SELECT * FROM sandbox_transactions WHERE id = ?').get(txId);
    const createdTx = formatTxRow(createdRow);

    // Store TEST notification preview only (real WhatsApp is strictly disabled in sandbox)
    const previewId = generateSandboxId('SBX-NOTIF');
    const messagePreview = buildTestNotificationPreview(createdTx);
    sandboxDb
      .prepare(`
        INSERT INTO sandbox_notification_previews (
          id, tx_id, external_payment_id, label, channel, recipient, message_preview, created_at
        ) VALUES (?, ?, ?, 'TEST', 'WhatsApp (Disabled in Sandbox — Preview Only)', ?, ?, ?)
      `)
      .run(previewId, txId, externalPaymentId, customerName, messagePreview, createdAt);

    writeAudit({
      eventType: transactionType,
      externalPaymentId,
      txId,
      accountId,
      amountIqd,
      balanceBeforeIqd,
      balanceAfterIqd,
      outcome: 'SYNCED_TEST',
      actor,
    });

    return {
      ok: true,
      duplicate: false,
      syncStatus: 'Synced (Test)',
      message: `Synced to ERP Sandbox Ledger as ${txId}.`,
      transaction: createdTx,
      balances: getAllSandboxBalancesMap(),
      accounts: getAllSandboxAccountsWithBalances(),
      notificationPreview: {
        id: previewId,
        txId,
        externalPaymentId,
        label: 'TEST',
        channel: 'WhatsApp (Disabled in Sandbox — Preview Only)',
        recipient: customerName,
        messagePreview,
        createdAt,
      },
    };
  });
}

function getAllSandboxTransactions() {
  const rows = sandboxDb
    .prepare('SELECT * FROM sandbox_transactions ORDER BY created_at DESC, rowid DESC')
    .all();
  return rows.map(formatTxRow);
}

function getAllSandboxNotificationPreviews() {
  return sandboxDb
    .prepare('SELECT * FROM sandbox_notification_previews ORDER BY created_at DESC, rowid DESC LIMIT 100')
    .all()
    .map((r) => ({
      id: r.id,
      txId: r.tx_id,
      externalPaymentId: r.external_payment_id,
      label: r.label,
      channel: r.channel,
      recipient: r.recipient,
      messagePreview: r.message_preview,
      createdAt: r.created_at,
    }));
}

function getAllSandboxAuditLogs() {
  return sandboxDb
    .prepare('SELECT * FROM sandbox_audit_log ORDER BY created_at DESC, rowid DESC LIMIT 100')
    .all()
    .map((r) => ({
      id: r.id,
      eventType: r.event_type,
      externalPaymentId: r.external_payment_id,
      txId: r.tx_id,
      accountId: r.account_id,
      amountIqd: Number(r.amount_iqd) || 0,
      balanceBeforeIqd: r.balance_before_iqd !== null ? Number(r.balance_before_iqd) : null,
      balanceAfterIqd: r.balance_after_iqd !== null ? Number(r.balance_after_iqd) : null,
      outcome: r.outcome,
      errorCode: r.error_code,
      errorMessage: r.error_message,
      actor: r.actor,
      createdAt: r.created_at,
    }));
}

function setSandboxOpeningBalance(accountId, amountIqd) {
  const id = String(accountId || '').trim().toLowerCase();
  if (!VALID_ACCOUNT_IDS.includes(id)) {
    throw new SandboxLedgerError('Invalid sandbox account ID.', 400, { code: 'INVALID_ACCOUNT' });
  }
  const amount = Math.round(Number(amountIqd));
  if (!Number.isFinite(amount) || amount < 0) {
    throw new SandboxLedgerError('Opening balance must be a non-negative IQD amount.', 400, {
      code: 'INVALID_AMOUNT',
    });
  }
  return atomic(() => {
    sandboxDb
      .prepare('UPDATE sandbox_accounts SET opening_balance_iqd = ?, updated_at = ? WHERE account_id = ?')
      .run(amount, new Date().toISOString(), id);
    return {
      accountId: id,
      balanceIqd: getSandboxAccountBalanceIqd(id),
      accounts: getAllSandboxAccountsWithBalances(),
      balances: getAllSandboxBalancesMap(),
    };
  });
}

function resetSandbox(initialBalances = {}) {
  return atomic(() => {
    sandboxDb.exec('DELETE FROM sandbox_transactions;');
    sandboxDb.exec('DELETE FROM sandbox_notification_previews;');
    sandboxDb.exec('DELETE FROM sandbox_audit_log;');
    const nowIso = new Date().toISOString();
    const upd = sandboxDb.prepare(
      'UPDATE sandbox_accounts SET opening_balance_iqd = ?, updated_at = ? WHERE account_id = ?'
    );
    for (const acc of SANDBOX_ACCOUNTS) {
      const val = Math.max(0, Math.round(Number(initialBalances[acc.id]) || 0));
      upd.run(val, nowIso, acc.id);
    }
    return {
      ok: true,
      resetAt: nowIso,
      accounts: getAllSandboxAccountsWithBalances(),
      balances: getAllSandboxBalancesMap(),
    };
  });
}

module.exports = {
  SANDBOX_DB_PATH: configuredPath,
  SANDBOX_ACCOUNTS,
  VALID_ACCOUNT_IDS,
  SandboxLedgerError,
  getSandboxAccountBalanceIqd,
  getAllSandboxAccountsWithBalances,
  getAllSandboxBalancesMap,
  syncSandboxTransaction,
  getAllSandboxTransactions,
  getAllSandboxNotificationPreviews,
  getAllSandboxAuditLogs,
  setSandboxOpeningBalance,
  resetSandbox,
};
