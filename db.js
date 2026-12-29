const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'ordercenter.db');
const db = new DatabaseSync(dbPath);
// Serialize concurrent write transactions cleanly without SQLITE_BUSY races
try { db.exec('PRAGMA busy_timeout = 5000;'); } catch (_) {}

// Password hashing helper (SHA-256 with salt)
function hashPassword(password) {
  const salt = 'ordercenter_salt_2026';
  return crypto.createHash('sha256').update(password + salt).digest('hex');
}

// Constant-time check of a password against a stored hash
function passwordMatches(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const a = Buffer.from(hashPassword(password), 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Initialize tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT UNIQUE NOT NULL,
    phone TEXT DEFAULT '',
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    partner TEXT DEFAULT 'Staff',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    account_id TEXT NOT NULL,
    to_account_id TEXT,
    amount REAL NOT NULL,
    currency TEXT DEFAULT 'IQD',
    exchange_rate REAL DEFAULT 1500,
    amount_iqd REAL,
    category TEXT NOT NULL,
    partner TEXT NOT NULL,
    notes TEXT,
    ref_number TEXT,
    date TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT
  );

  CREATE TABLE IF NOT EXISTS opening_balances (
    account_id TEXT PRIMARY KEY,
    amount REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS loans (
    id TEXT PRIMARY KEY,
    direction TEXT NOT NULL,
    partner TEXT NOT NULL,
    person_name TEXT NOT NULL,
    amount REAL NOT NULL,
    currency TEXT DEFAULT 'IQD',
    exchange_rate REAL DEFAULT 1500,
    account_id TEXT NOT NULL,
    remaining_amount REAL NOT NULL,
    status TEXT DEFAULT 'active',
    date TEXT NOT NULL,
    notes TEXT,
    tx_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS loan_repayments (
    id TEXT PRIMARY KEY,
    loan_id TEXT NOT NULL,
    person_name TEXT NOT NULL,
    partner TEXT NOT NULL,
    amount REAL NOT NULL,
    currency TEXT DEFAULT 'IQD',
    exchange_rate REAL DEFAULT 1500,
    amount_iqd REAL,
    account_id TEXT NOT NULL,
    date TEXT NOT NULL,
    notes TEXT,
    tx_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS financial_audit_log (
    id TEXT PRIMARY KEY,
    action_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    tx_id TEXT,
    reference_number TEXT DEFAULT '',
    confirmed_account_id TEXT NOT NULL,
    confirmed_to_account_id TEXT,
    previous_form_account_id TEXT,
    previous_form_to_account_id TEXT,
    amount REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'IQD',
    exchange_rate REAL,
    amount_iqd REAL NOT NULL,
    balance_before REAL,
    balance_after REAL,
    to_balance_before REAL,
    to_balance_after REAL,
    partner TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    confirmed_by TEXT NOT NULL,
    confirmed_at TEXT NOT NULL,
    idempotency_key TEXT
  );

  CREATE TABLE IF NOT EXISTS admin_audit_log (
    id TEXT PRIMARY KEY,
    admin_id TEXT NOT NULL,
    admin_name TEXT NOT NULL,
    admin_username TEXT DEFAULT '',
    action_type TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    previous_values_json TEXT DEFAULT '{}',
    updated_values_json TEXT DEFAULT '{}',
    metadata_json TEXT DEFAULT '{}',
    created_at TEXT NOT NULL
  );
`);

// High-entropy collision-proof ID generator (prevents clashing saves from colliding)
function generateSecureId(prefix = 'REC') {
  const ts = Date.now().toString(36);
  const rnd = crypto.randomBytes(6).toString('hex');
  return `${prefix}_${ts}_${rnd}`;
}

// Migrations: ensure columns exist
try { db.exec("ALTER TABLE transactions ADD COLUMN currency TEXT DEFAULT 'IQD'"); } catch (e) {}
try { db.exec("ALTER TABLE transactions ADD COLUMN exchange_rate REAL DEFAULT 1500"); } catch (e) {}
try { db.exec("ALTER TABLE transactions ADD COLUMN amount_iqd REAL"); } catch (e) {}
try { db.exec("ALTER TABLE users ADD COLUMN phone TEXT DEFAULT ''"); } catch (e) {}
try { db.exec("ALTER TABLE loan_repayments ADD COLUMN idempotency_key TEXT"); } catch (e) {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_loan_rep_idempotency ON loan_repayments(idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> ''"); } catch (e) {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_financial_audit_idempotency ON financial_audit_log(idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> ''"); } catch (e) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_admin_audit_created_at ON admin_audit_log(created_at DESC)"); } catch (e) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_admin_audit_entity ON admin_audit_log(entity_type, entity_id)"); } catch (e) {}

// Phone number normalization helper (no fixed length limit; must contain at least one digit)
function formatPhoneNumber(input) {
  const cleaned = String(input || '').trim().replace(/\s+/g, ' ');
  if (!cleaned || !/\d/.test(cleaned)) return null;
  return cleaned;
}

// Seed default users ONLY on initial installation when users table is completely empty
// (Fixes E-C7: deleted accounts will never return on reboot with public passwords)
const countUsersRow = db.prepare('SELECT COUNT(*) as count FROM users').get();
const countUsers = countUsersRow ? countUsersRow.count : 0;
const now = new Date().toISOString().split('T')[0];

if (countUsers === 0) {
  const insertUser = db.prepare(`
    INSERT INTO users (id, name, username, password_hash, role, partner, active, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `);
  insertUser.run('usr_admin', 'Wazham', 'admin', hashPassword('admin123'), 'admin', 'Wazham', now);
  insertUser.run('usr_wazham', 'Wazham', 'wazham', hashPassword('admin123'), 'admin', 'Wazham', now);
  insertUser.run('usr_sarwar', 'Sarwar', 'sarwar', hashPassword('sarwar123'), 'user', 'Sarwar', now);
  insertUser.run('usr_staff', 'Staff User', 'user', hashPassword('user123'), 'user', 'Staff', now);
  console.log('[DB] Seeded initial portal accounts for fresh setup.');
}

// Seed default exchange rate in system_settings if not present
const existingRate = db.prepare("SELECT value FROM system_settings WHERE key = 'exchange_rate'").get();
if (!existingRate) {
  db.prepare("INSERT INTO system_settings (key, value, updated_at) VALUES ('exchange_rate', '1500', ?)").run(new Date().toISOString());
}

// Seed opening balances if empty
const countBalancesRow = db.prepare('SELECT COUNT(*) as count FROM opening_balances').get();
const countBalances = countBalancesRow ? countBalancesRow.count : 0;

if (countBalances === 0) {
  const accounts = ['fib', 'cihan', 'qi', 'hyperpost', 'cash'];
  const insertStmt = db.prepare('INSERT INTO opening_balances (account_id, amount, updated_at) VALUES (?, ?, ?)');
  const nowIso = new Date().toISOString();
  accounts.forEach(acc => insertStmt.run(acc, 0, nowIso));
  console.log('[DB] Seeded 5 account opening balances.');
}


// ==========================================
// LEDGER HELPERS (rounding, balances, atomic blocks)
// ==========================================
const VALID_ACCOUNTS = ['fib', 'cihan', 'qi', 'hyperpost', 'cash'];
const VALID_TX_TYPES = ['income', 'expense', 'withdrawal', 'transfer'];
const CLOSE_TOLERANCE = 0.005;

class LedgerError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

// USD -> cents, IQD -> whole dinars
function roundMoney(amount, currency) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return NaN;
  return currency === 'USD' ? Math.round(n * 100) / 100 : Math.round(n);
}

function computeAmountIQD(amount, currency, rate) {
  const amt = roundMoney(amount, currency);
  return currency === 'USD' ? Math.round(amt * Number(rate)) : amt;
}

// Runs fn inside one SQLite transaction; nested calls join the outer one.
let txDepth = 0;
function atomic(fn) {
  if (txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    txDepth--;
  }
}

// IQD value of a stored transaction row, computed EXACTLY like the screen (toIQD in index.html):
// non-USD rows use `amount`; USD rows use the stored amount_iqd, falling back to amount * rate.
function rowAmountIQD(t) {
  const currency = t.currency || 'IQD';
  if (currency !== 'USD') return Number(t.amount) || 0;
  if (t.amount_iqd !== null && t.amount_iqd !== undefined) return Number(t.amount_iqd) || 0;
  return (Number(t.amount) || 0) * (Number(t.exchange_rate) || 1500);
}

// All five account balances, same rules as the screen's accountBalances
function allAccountBalances() {
  const balances = { fib: 0, cihan: 0, qi: 0, hyperpost: 0, cash: 0 };
  db.prepare('SELECT account_id, amount FROM opening_balances').all().forEach(r => { balances[r.account_id] = Number(r.amount) || 0; });
  db.prepare('SELECT type, account_id, to_account_id, amount, currency, exchange_rate, amount_iqd FROM transactions').all().forEach(t => {
    const v = rowAmountIQD(t);
    if (t.type === 'income') balances[t.account_id] = (balances[t.account_id] || 0) + v;
    else if (t.type === 'expense' || t.type === 'withdrawal') balances[t.account_id] = (balances[t.account_id] || 0) - v;
    else if (t.type === 'transfer') {
      balances[t.account_id] = (balances[t.account_id] || 0) - v;
      if (t.to_account_id) balances[t.to_account_id] = (balances[t.to_account_id] || 0) + v;
    }
  });
  return balances;
}

// Current IQD balance of one account (opening + all transactions), optionally ignoring some tx ids
function accountBalance(accountId, excludeTxIds = []) {
  const ob = db.prepare('SELECT amount FROM opening_balances WHERE account_id = ?').get(accountId);
  let bal = ob ? Number(ob.amount) || 0 : 0;
  const rows = db.prepare('SELECT id, type, account_id, to_account_id, amount, currency, exchange_rate, amount_iqd FROM transactions WHERE account_id = ? OR to_account_id = ?').all(accountId, accountId);
  rows.forEach(t => {
    if (excludeTxIds.includes(t.id)) return;
    const v = rowAmountIQD(t);
    if (t.account_id === accountId) {
      if (t.type === 'income') bal += v;
      else if (t.type === 'expense' || t.type === 'withdrawal' || t.type === 'transfer') bal -= v;
    }
    if (t.type === 'transfer' && t.to_account_id === accountId) bal += v;
  });
  return bal;
}

const ACCOUNT_DISPLAY_NAMES = {
  fib: 'FIB (First Iraqi Bank)',
  cihan: 'Cihan Bank',
  qi: 'Qi Card',
  hyperpost: 'Hyper Post',
  cash: 'Cash Safe'
};

// Strict insufficient balance guard: runs INSIDE atomic() (BEGIN IMMEDIATE write lock)
// Guarantees Available Account Balance >= Transaction Amount for every outgoing movement.
function assertSufficientFunds(accountId, requestedIQD, {
  excludeTxIds = [],
  originalAmount = null,
  currency = 'IQD',
  exchangeRate = null
} = {}) {
  const available = Math.round(Number(accountBalance(accountId, excludeTxIds)) || 0);
  const requested = Math.round(Number(requestedIQD) || 0);
  if (requested > available) {
    const shortfall = Math.max(0, requested - available);
    const accountName = ACCOUNT_DISPLAY_NAMES[accountId] || String(accountId || '').toUpperCase();
    const curr = currency === 'USD' ? 'USD' : 'IQD';
    const origPart = curr === 'USD' && originalAmount !== null
      ? ` ($${Number(originalAmount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD @ 1 USD = ${Math.round(Number(exchangeRate) || 1500).toLocaleString('en-US')} IQD)`
      : '';
    throw new LedgerError(
      `Insufficient Account Balance: ${accountName} has ${available.toLocaleString('en-US')} IQD available, requested ${requested.toLocaleString('en-US')} IQD${origPart} (Insufficient Funds: ${shortfall.toLocaleString('en-US')} IQD). Transaction Blocked.`,
      400,
      {
        code: 'INSUFFICIENT_BALANCE',
        accountId,
        accountName,
        availableBalance: available,
        requestedAmount: requested,
        shortfall,
        originalAmount: originalAmount !== null ? Number(originalAmount) : requested,
        currency: curr,
        exchangeRate: Number(exchangeRate) > 0 ? Number(exchangeRate) : null
      }
    );
  }
  return available;
}

// Feature switches stored in system_settings ('1' = on, '0' = off). Missing = default.
// feature_whatsapp_alerts: WhatsApp financial alerts (default ON; nothing is sent until an admin links a number and turns on recipients)
// feature_pdf_statements: A4 PDF account statements (default OFF: needs Chromium on the server, which the container does not have)
const FEATURE_DEFAULTS = { feature_delete_repayment: true, feature_whatsapp_alerts: true, feature_pdf_statements: false };
function getFeatures() {
  const out = { ...FEATURE_DEFAULTS };
  Object.keys(FEATURE_DEFAULTS).forEach(k => {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(k);
    if (row) out[k] = row.value === '1';
  });
  return out;
}
function setFeature(key, on) {
  if (!(key in FEATURE_DEFAULTS)) throw new LedgerError('Unknown feature switch.', 400);
  db.prepare('INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, on ? '1' : '0', new Date().toISOString());
  return getFeatures();
}

function findTxLink(txId) {
  if (!txId) return null;
  const loan = db.prepare('SELECT id FROM loans WHERE tx_id = ?').get(txId);
  if (loan) return { kind: 'loan', id: loan.id };
  const rep = db.prepare('SELECT id, loan_id FROM loan_repayments WHERE tx_id = ?').get(txId);
  if (rep) return { kind: 'repayment', id: rep.id, loanId: rep.loan_id };
  return null;
}

function mapTxRow(t) {
  const currency = t.currency === 'USD' ? 'USD' : 'IQD';
  const storedRate = Number(t.exchange_rate) > 0 ? Number(t.exchange_rate) : null;
  const effectiveUsdRate = storedRate || (t.amount > 0 && t.amount_iqd > 0 ? Number(t.amount_iqd) / Number(t.amount) : 1500);
  return {
    id: t.id,
    type: t.type,
    accountId: t.account_id,
    toAccountId: t.to_account_id,
    amount: t.amount,
    currency,
    exchangeRate: currency === 'USD' ? effectiveUsdRate : storedRate,
    amountIQD: t.amount_iqd !== null && t.amount_iqd !== undefined ? t.amount_iqd : (currency === 'USD' ? (Number(t.amount) * effectiveUsdRate) : Number(t.amount)),
    category: t.category,
    partner: t.partner,
    notes: t.notes,
    refNumber: t.ref_number,
    date: t.date,
    createdAt: t.created_at,
    createdBy: t.created_by
  };
}

function mapLoanRow(l) {
  return {
    id: l.id,
    direction: l.direction,
    partner: l.partner,
    personName: l.person_name,
    amount: l.amount,
    currency: l.currency || 'IQD',
    exchangeRate: l.exchange_rate || 1500,
    accountId: l.account_id,
    remainingAmount: l.remaining_amount,
    status: l.status || 'active',
    date: l.date,
    notes: l.notes,
    txId: l.tx_id,
    createdAt: l.created_at
  };
}

function mapRepRow(r) {
  return {
    id: r.id,
    loanId: r.loan_id,
    personName: r.person_name,
    partner: r.partner,
    amount: r.amount,
    currency: r.currency || 'IQD',
    exchangeRate: r.exchange_rate || 1500,
    amountIQD: r.amount_iqd,
    accountId: r.account_id,
    date: r.date,
    notes: r.notes,
    txId: r.tx_id,
    createdAt: r.created_at
  };
}

function currentRate() {
  const row = db.prepare("SELECT value FROM system_settings WHERE key = 'exchange_rate'").get();
  return row ? Number(row.value) || 1500 : 1500;
}

// Normalises + validates a full transaction (create or merged update). Throws LedgerError.
function normaliseTx(tx) {
  const type = tx.type;
  if (!VALID_TX_TYPES.includes(type)) throw new LedgerError('Invalid transaction type.');
  if (!VALID_ACCOUNTS.includes(tx.accountId)) throw new LedgerError('Invalid account specified.');
  const currency = tx.currency === 'USD' ? 'USD' : 'IQD';
  const amount = roundMoney(tx.amount, currency);
  if (!Number.isFinite(amount) || amount <= 0) throw new LedgerError('Amount must be a number greater than 0.');
  const rate = Number(tx.exchangeRate) > 0 ? Number(tx.exchangeRate) : currentRate();
  let toAccountId = null;
  if (type === 'transfer') {
    if (!tx.toAccountId || tx.accountId === tx.toAccountId) throw new LedgerError('Source and destination accounts must be different.');
    if (!VALID_ACCOUNTS.includes(tx.toAccountId)) throw new LedgerError('Invalid destination account specified.');
    toAccountId = tx.toAccountId;
  }
  return { ...tx, type, currency, amount, exchangeRate: rate, amountIQD: computeAmountIQD(amount, currency, rate), toAccountId };
}

const MISSING_LOAN_TX_MSG = "This loan's original entry is missing; it can't be deleted or changed automatically. Contact the administrator.";
function loanTxMissing(loan) {
  return !!loan.tx_id && !db.prepare('SELECT id FROM transactions WHERE id = ?').get(loan.tx_id);
}

const LOAN_LINK_MSG = 'This transaction belongs to a loan. Edit or delete the loan (or its repayment) instead.';

// Canonical Partner Identity & Financial Accounting (Sarwar & Wazham)
// Source of truth shared by backend API and frontend screens:
//   - Income Brought = Historical qualifying partner income contributions (NEVER reduced by loans or Pay Back repayments)
//   - Active Loan    = Sum of outstanding personal partner loans (direction = 'given', borrower = partner) minus valid repayments
//   - Net Due        = Income Brought - Active Loan (may be negative; never clamped to zero)
function resolvePartnerKey(name) {
  if (!name) return null;
  const s = String(name).trim().toLowerCase();
  if (s === 'sarwar' || s === 'سەروەر') return 'Sarwar';
  if (s === 'wazham' || s === 'واژام') return 'Wazham';
  return null;
}

function resolveLoanBorrowerPartnerKey(loan) {
  if (!loan) return null;
  const person = String(loan.personName !== undefined ? loan.personName : (loan.person_name || '')).trim();
  if (person) {
    // Explicit party identity present: only counts as a partner loan if the party itself is Sarwar or Wazham
    return resolvePartnerKey(person);
  }
  // Legacy fallback only when person_name was left completely empty
  return resolvePartnerKey(loan.partner);
}

function getPartnerAccounting() {
  const txs = db.prepare('SELECT * FROM transactions').all();
  const loans = db.prepare('SELECT * FROM loans').all();
  const reps = db.prepare('SELECT * FROM loan_repayments').all();

  const linkedLoanTxIds = new Set(loans.map(l => l.tx_id).filter(Boolean));
  const linkedRepTxIds = new Set(reps.map(r => r.tx_id).filter(Boolean));
  const loanOnlyCats = new Set(['company loan (taken)', 'company loan (given)', 'partner loan repayment', 'company loan repayment']);

  // 1. Historical Income Brought (qualifying non-loan partner income contributions only)
  const incomeBrought = { Sarwar: 0, Wazham: 0 };
  for (const t of txs) {
    if (t.type !== 'income') continue;
    const cat = String(t.category || '').trim().toLowerCase();
    const isLoanOrRepaymentTx =
      linkedLoanTxIds.has(t.id) ||
      linkedRepTxIds.has(t.id) ||
      loanOnlyCats.has(cat) ||
      cat.includes('loan') ||
      cat.includes('advance') ||
      cat.includes('قەرز');
    if (isLoanOrRepaymentTx) continue;
    const pKey = resolvePartnerKey(t.partner);
    if (pKey) {
      incomeBrought[pKey] += rowAmountIQD(t);
    }
  }

  // 2. Active Loan (personal loans given TO Sarwar/Wazham minus valid deduplicated repayments)
  const repsByLoanId = new Map();
  const seenRepIds = new Set();
  for (const r of reps) {
    if (!r.loan_id || seenRepIds.has(r.id)) continue;
    seenRepIds.add(r.id);
    if (!repsByLoanId.has(r.loan_id)) repsByLoanId.set(r.loan_id, []);
    repsByLoanId.get(r.loan_id).push(r);
  }

  const activeLoan = { Sarwar: 0, Wazham: 0 };
  const totalBorrowedByPartner = { Sarwar: 0, Wazham: 0 };
  const totalRepaidByPartner = { Sarwar: 0, Wazham: 0 };
  const partnerLoansTakenHistorical = { Sarwar: 0, Wazham: 0 };

  for (const l of loans) {
    const partyKey = resolveLoanBorrowerPartnerKey(l);
    if (!partyKey) continue;

    const currency = l.currency || 'IQD';
    const rate = Number(l.exchange_rate) || 1500;
    const principalNative = roundMoney(l.amount, currency) || 0;
    const principalIQD = computeAmountIQD(principalNative, currency, rate);

    if (l.direction === 'borrowed') {
      // Historical "Company Takes Loan" from Sarwar/Wazham: always uses ORIGINAL principal (never reduced on Pay Back!)
      partnerLoansTakenHistorical[partyKey] += principalIQD;
      continue;
    }

    if (l.direction !== 'given') continue;

    const loanReps = repsByLoanId.get(l.id) || [];
    const repaidNative = roundMoney(
      loanReps.reduce((sum, r) => sum + (Number(r.amount) > 0 ? Number(r.amount) : 0), 0),
      currency
    ) || 0;

    let outstandingNative;
    if (loanReps.length > 0) {
      outstandingNative = roundMoney(Math.max(0, principalNative - repaidNative), currency);
    } else {
      outstandingNative = l.status === 'paid' ? 0 : roundMoney(Math.max(0, Number(l.remaining_amount ?? principalNative)), currency);
    }
    if (!(outstandingNative >= CLOSE_TOLERANCE)) outstandingNative = 0;

    totalBorrowedByPartner[partyKey] += principalIQD;
    totalRepaidByPartner[partyKey] += computeAmountIQD(Math.min(principalNative, repaidNative), currency, rate);
    activeLoan[partyKey] += computeAmountIQD(outstandingNative, currency, rate);
  }

  // Historical Income Brought = Non-loan partner income + Original historical principal of "Company Takes Loan" from partner
  const totalIncomeBrought = {
    Sarwar: incomeBrought.Sarwar + partnerLoansTakenHistorical.Sarwar,
    Wazham: incomeBrought.Wazham + partnerLoansTakenHistorical.Wazham
  };

  // 3. Net Due to Partner = Income Brought - Active Loan (negative allowed, never clamped to 0)
  return {
    Sarwar: {
      incomeBrought: totalIncomeBrought.Sarwar,
      activeLoan: activeLoan.Sarwar,
      totalBorrowed: totalBorrowedByPartner.Sarwar,
      totalRepaid: totalRepaidByPartner.Sarwar,
      netDue: totalIncomeBrought.Sarwar - activeLoan.Sarwar
    },
    Wazham: {
      incomeBrought: totalIncomeBrought.Wazham,
      activeLoan: activeLoan.Wazham,
      totalBorrowed: totalBorrowedByPartner.Wazham,
      totalRepaid: totalRepaidByPartner.Wazham,
      netDue: totalIncomeBrought.Wazham - activeLoan.Wazham
    }
  };
}

// ==========================================
// AUTHORITATIVE OPERATING ANALYTICS & DATE FILTERING
// ==========================================
const BUSINESS_TIMEZONE = process.env.ERP_TIMEZONE || 'Asia/Baghdad';
const OPERATING_LOAN_ONLY_CATS = new Set([
  'company loan (taken)',
  'company loan (given)',
  'partner loan repayment',
  'company loan repayment',
  'partner loan / advance',
  'loan given to person / company',
  'loan received from person / company',
  'loan repayment received',
  'loan repayment paid',
  'company borrows loan',
  'company gives loan',
  'company repays loan',
  'loan repayment'
]);

function isValidYmd(str) {
  if (!str || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function validateDateRange(fromDate = '', toDate = '') {
  const from = String(fromDate || '').trim();
  const to = String(toDate || '').trim();
  if (from && !isValidYmd(from)) {
    throw new LedgerError('Invalid From Date format. Expected YYYY-MM-DD.', 400);
  }
  if (to && !isValidYmd(to)) {
    throw new LedgerError('Invalid To Date format. Expected YYYY-MM-DD.', 400);
  }
  if (from && to && from > to) {
    throw new LedgerError('From Date cannot be later than To Date.', 400);
  }
  return { from, to };
}

function getBusinessLocalDate(rawDate, fallbackCreatedAt) {
  const s = String(rawDate || '').trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      try {
        const parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: BUSINESS_TIMEZONE,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        }).formatToParts(d);
        const get = (type) => (parts.find(p => p.type === type) || {}).value || '';
        return `${get('year')}-${get('month')}-${get('day')}`;
      } catch (_) {
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      }
    }
  }
  const localMatch = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (localMatch) return localMatch[1];
  if (fallbackCreatedAt) {
    return getBusinessLocalDate(fallbackCreatedAt, '');
  }
  return '';
}

function classifyOperatingTx(tx, linkedLoanTxIds, linkedRepTxIds) {
  const cat = String((tx && tx.category) || '').trim().toLowerCase();
  const isLoan = Boolean(
    linkedLoanTxIds.has(tx.id) ||
    linkedRepTxIds.has(tx.id) ||
    OPERATING_LOAN_ONLY_CATS.has(cat) ||
    cat.includes('loan') ||
    cat.includes('advance') ||
    cat.includes('قەرز')
  );
  const isDrawing = Boolean(
    tx.type === 'withdrawal' ||
    cat.includes('drawing') ||
    cat.includes('ڕاکێشان')
  );
  return { isLoan, isDrawing };
}

// Single authoritative operating P&L & category breakdown (matches Dashboard UI rules)
function getOperatingAnalytics({ fromDate = '', toDate = '' } = {}) {
  const { from, to } = validateDateRange(fromDate, toDate);
  const balances = allAccountBalances();
  const totalLiquidity = Object.values(balances).reduce((s, v) => s + (Number(v) || 0), 0);

  const allTxs = db.prepare('SELECT * FROM transactions ORDER BY date DESC, created_at DESC, id DESC').all();
  const loans = db.prepare('SELECT tx_id FROM loans WHERE tx_id IS NOT NULL').all();
  const reps = db.prepare('SELECT tx_id FROM loan_repayments WHERE tx_id IS NOT NULL').all();
  const linkedLoanTxIds = new Set(loans.map(l => l.tx_id).filter(Boolean));
  const linkedRepTxIds = new Set(reps.map(r => r.tx_id).filter(Boolean));

  const filteredTxs = (from || to)
    ? allTxs.filter(tx => {
        const localDate = getBusinessLocalDate(tx.date, tx.created_at);
        if (!localDate) return false;
        if (from && localDate < from) return false;
        if (to && localDate > to) return false;
        return true;
      })
    : allTxs;

  let totalRevenue = 0;
  let totalExpenses = 0;
  let excludedLoanInflows = 0;
  let excludedLoanRepaymentInflows = 0;
  let excludedLoanOutflows = 0;
  let excludedPartnerDrawings = 0;
  let internalTransfersVolume = 0;
  let excludedCount = 0;
  const incomeCats = {};
  const expenseCats = {};

  for (const tx of filteredTxs) {
    const amt = rowAmountIQD(tx);
    const catLabel = tx.category || 'General Operations';
    const { isLoan, isDrawing } = classifyOperatingTx(tx, linkedLoanTxIds, linkedRepTxIds);

    if (tx.type === 'transfer') {
      internalTransfersVolume += amt;
      continue;
    }

    if (isDrawing || tx.type === 'withdrawal') {
      excludedCount += 1;
      if (isLoan) {
        excludedLoanOutflows += amt;
      } else {
        excludedPartnerDrawings += amt;
      }
      continue;
    }

    if (tx.type === 'income') {
      if (isLoan) {
        excludedCount += 1;
        if (linkedRepTxIds.has(tx.id) || String(catLabel).toLowerCase().includes('repayment')) {
          excludedLoanRepaymentInflows += amt;
        } else {
          excludedLoanInflows += amt;
        }
      } else {
        totalRevenue += amt;
        incomeCats[catLabel] = (incomeCats[catLabel] || 0) + amt;
      }
      continue;
    }

    if (tx.type === 'expense') {
      if (isLoan) {
        excludedCount += 1;
        excludedLoanOutflows += amt;
      } else {
        totalExpenses += amt;
        expenseCats[catLabel] = (expenseCats[catLabel] || 0) + amt;
      }
    }
  }

  return {
    period: {
      fromDate: from || null,
      toDate: to || null,
      isFiltered: Boolean(from || to),
      timezone: BUSINESS_TIMEZONE
    },
    balances,
    totalLiquidity,
    transactionCount: filteredTxs.length,
    totalRevenue,
    totalExpenses,
    netProfit: totalRevenue - totalExpenses,
    incomeCats,
    expenseCats,
    reconciliation: {
      excludedCount,
      excludedLoanInflows,
      excludedLoanRepaymentInflows,
      excludedLoanOutflows,
      excludedPartnerDrawings,
      internalTransfersVolume
    }
  };
}

// DB Operations
module.exports = {
  LedgerError,
  VALID_ACCOUNTS,
  roundMoney,
  computeAmountIQD,
  resolvePartnerKey,
  resolveLoanBorrowerPartnerKey,
  getPartnerAccounting,
  getOperatingAnalytics,
  validateDateRange,
  getBusinessLocalDate,
  isValidYmd,
  atomic,
  accountBalance,
  allAccountBalances,
  assertSufficientFunds,
  ACCOUNT_DISPLAY_NAMES,
  findTxLink,
  getFeatures,
  setFeature,
  db,
  hashPassword,
  passwordMatches,
  formatPhoneNumber,

  // User Management
  getUserByUsername: (identifier) => {
    const clean = (identifier || '').trim().toLowerCase();
    return db.prepare('SELECT * FROM users WHERE LOWER(username) = ?').get(clean);
  },

  getUserById: (id) => {
    const u = db.prepare('SELECT id, name, username, phone, role, partner, active, created_at FROM users WHERE id = ?').get(id);
    if (!u) return null;
    return { ...u, phone: u.phone || '' };
  },

  getAllUsers: () => {
    return db.prepare('SELECT id, name, username, phone, role, partner, active, created_at FROM users ORDER BY created_at ASC').all().map(u => ({
      ...u,
      phone: u.phone || '',
      createdAt: u.created_at || new Date().toISOString().split('T')[0]
    }));
  },

  createUser: ({ name, username, phone, password, role, partner }) => {
    const id = generateSecureId('usr');
    const createdAt = new Date().toISOString().split('T')[0];
    const passwordHash = hashPassword(password);
    const assignedRole = (role === 'admin') ? 'admin' : 'user';
    const formattedPhone = formatPhoneNumber(phone) || '';

    db.prepare(`
      INSERT INTO users (id, name, username, phone, password_hash, role, partner, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(id, name.trim(), username.trim().toLowerCase(), formattedPhone, passwordHash, assignedRole, partner || 'Staff', createdAt);

    return { id, name: name.trim(), username: username.trim().toLowerCase(), phone: formattedPhone, role: assignedRole, partner: partner || 'Staff', active: 1, created_at: createdAt, createdAt };
  },

  updateUserPhone: (id, phone) => {
    const formattedPhone = formatPhoneNumber(phone);
    if (!formattedPhone) {
      throw new Error('Please enter a valid phone number.');
    }
    db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(formattedPhone, id);
    return formattedPhone;
  },

  updateUserStatus: (id, active) => {
    db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    return true;
  },

  updateUserPassword: (username, newPassword) => {
    const passwordHash = hashPassword(newPassword);
    db.prepare('UPDATE users SET password_hash = ? WHERE username = ?').run(passwordHash, username.trim().toLowerCase());
    return true;
  },

  deleteUser: (id) => {
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    return true;
  },

  // Sessions
  createSession: (userId) => {
    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, userId, now);
    return token;
  },

  getSessionUser: (token) => {
    if (!token) return null;
    const session = db.prepare('SELECT user_id, created_at FROM sessions WHERE token = ?').get(token);
    if (!session) return null;
    // Expire sessions after 30 days
    const sessionAge = Date.now() - new Date(session.created_at).getTime();
    const maxAge = 30 * 24 * 60 * 60 * 1000;
    if (sessionAge > maxAge) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      return null;
    }
    return db.prepare(`
      SELECT u.id, u.name, u.username, u.phone, u.role, u.partner, u.active 
      FROM users u 
      WHERE u.id = ? AND u.active = 1
    `).get(session.user_id);
  },

  deleteSession: (token) => {
    if (!token) return;
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  },

  // Transactions (Newest First with deterministic created_at & id tie-breakers)
  getAllTransactions: () => {
    return db.prepare('SELECT * FROM transactions ORDER BY date DESC, created_at DESC, id DESC').all().map(mapTxRow);
  },

  // Low-level insert of an already-normalised transaction (no auto-booking)
  _insertTxRow: (n, createdBy) => {
    let id = n.id;
    if (!id || String(id).length < 10 || db.prepare('SELECT id FROM transactions WHERE id = ?').get(id)) {
      id = generateSecureId('TX');
    }
    const createdAt = n.createdAt || new Date().toISOString();
    const date = n.date || new Date().toISOString();
    db.prepare(`
      INSERT INTO transactions (id, type, account_id, to_account_id, amount, currency, exchange_rate, amount_iqd, category, partner, notes, ref_number, date, created_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, n.type, n.accountId, n.toAccountId || null, n.amount, n.currency, n.exchangeRate, n.amountIQD,
      n.category || 'General Operations', n.partner || '', n.notes || '', n.refNumber || '', date, createdAt, createdBy || 'Wazham'
    );
    return mapTxRow(db.prepare('SELECT * FROM transactions WHERE id = ?').get(id));
  },

  createTransaction: (tx, createdBy) => atomic(() => {
    const n = normaliseTx(tx || {});
    if (n.type === 'expense' || n.type === 'withdrawal' || n.type === 'transfer') {
      assertSufficientFunds(n.accountId, n.amountIQD, {
        originalAmount: n.amount,
        currency: n.currency,
        exchangeRate: n.exchangeRate
      });
    }
    const created = module.exports._insertTxRow(n, createdBy);

    // Only auto-book a borrowed debt if explicitly 'Company Loan (Taken)' and NOT already booked
    const catLower = (n.category || '').toLowerCase().trim();
    if (catLower === 'company loan (taken)' && n.type === 'income') {
      const existingLoan = db.prepare('SELECT id FROM loans WHERE tx_id = ?').get(created.id);
      if (!existingLoan) {
        db.prepare(`
          INSERT INTO loans (id, direction, partner, person_name, amount, currency, exchange_rate, account_id, remaining_amount, status, date, notes, tx_id, created_at)
          VALUES (?, 'borrowed', ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        `).run(
          generateSecureId('LN'), n.partner || 'Wazham', n.partner || 'Partner', n.amount, n.currency, n.exchangeRate,
          n.accountId, n.amount, created.date, n.notes || 'Partner loan to company (Liability booked)', created.id, created.createdAt
        );
      }
    }
    return created;
  }),

  updateTransaction: (id, tx) => atomic(() => {
    const row = db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
    if (!row) throw new LedgerError('Transaction not found.', 404);
    if (findTxLink(id)) throw new LedgerError(LOAN_LINK_MSG, 409, { code: 'LINKED_TO_LOAN' });
    const merged = { ...mapTxRow(row) };
    Object.keys(tx || {}).forEach(k => { if (tx[k] !== undefined && k !== 'id' && k !== 'amountIQD' && k !== 'createdAt' && k !== 'createdBy') merged[k] = tx[k]; });
    const n = normaliseTx(merged);
    if (n.type === 'expense' || n.type === 'withdrawal' || n.type === 'transfer') {
      assertSufficientFunds(n.accountId, n.amountIQD, {
        excludeTxIds: [id],
        originalAmount: n.amount,
        currency: n.currency,
        exchangeRate: n.exchangeRate
      });
    }
    db.prepare(`
      UPDATE transactions
      SET type = ?, account_id = ?, to_account_id = ?, amount = ?, currency = ?, exchange_rate = ?, amount_iqd = ?, category = ?, partner = ?, notes = ?, ref_number = ?, date = ?
      WHERE id = ?
    `).run(
      n.type, n.accountId, n.toAccountId || null, n.amount, n.currency, n.exchangeRate, n.amountIQD,
      n.category || 'General Operations', n.partner || '', n.notes || '', n.refNumber || '', n.date, id
    );
    return mapTxRow(db.prepare('SELECT * FROM transactions WHERE id = ?').get(id));
  }),

  deleteTransaction: (id) => atomic(() => {
    const row = db.prepare('SELECT id FROM transactions WHERE id = ?').get(id);
    if (!row) throw new LedgerError('Transaction not found.', 404);
    if (findTxLink(id)) throw new LedgerError(LOAN_LINK_MSG, 409, { code: 'LINKED_TO_LOAN' });
    db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
    return true;
  }),

  // Full copy of the database file before any destructive bulk action (VACUUM INTO, outside a transaction)
  snapshotDatabase: (label) => {
    const backupsDir = path.join(dataDir, 'backups');
    if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(backupsDir, `ordercenter_${String(label || 'snapshot').replace(/[^a-z0-9_-]/gi, '')}_${ts}.db`);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    // Keep only the newest 20 bulk-delete/reset database snapshots (JSON restore snapshots are untouched)
    try {
      const snaps = fs.readdirSync(backupsDir)
        .filter(f => /^ordercenter_pre(clear|reset)[a-z_]*_.*\.db$/i.test(f))
        .map(f => ({ f, t: fs.statSync(path.join(backupsDir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      snaps.slice(20).forEach(x => fs.unlinkSync(path.join(backupsDir, x.f)));
    } catch (e) { console.warn('[DB] Snapshot pruning skipped:', e.message); }
    return file;
  },

  // Full reset (transactions, loans, repayments, opening balances to 0) in one SQLite transaction
  resetEverything: () => atomic(() => {
    db.prepare('DELETE FROM loan_repayments').run();
    db.prepare('DELETE FROM loans').run();
    db.prepare('DELETE FROM transactions').run();
    const now = new Date().toISOString();
    ['fib', 'cihan', 'qi', 'hyperpost', 'cash'].forEach(a =>
      db.prepare('INSERT OR REPLACE INTO opening_balances (account_id, amount, updated_at) VALUES (?, 0, ?)').run(a, now));
    return true;
  }),

  clearAllTransactions: () => {
    db.prepare('DELETE FROM transactions').run();
    return true;
  },

  // Loans DB Operations (Newest First with deterministic created_at & id tie-breakers)
  getAllLoans: () => {
    return db.prepare('SELECT * FROM loans ORDER BY date DESC, created_at DESC, id DESC').all().map(l => ({
      id: l.id,
      direction: l.direction,
      partner: l.partner,
      personName: l.person_name,
      amount: l.amount,
      currency: l.currency || 'IQD',
      exchangeRate: l.exchange_rate || 1500,
      accountId: l.account_id,
      remainingAmount: l.remaining_amount,
      status: l.status || 'active',
      date: l.date,
      notes: l.notes,
      txId: l.tx_id,
      createdAt: l.created_at
    }));
  },

  // Legacy loan-only insert (kept for old callers that send their own txId)
  createLoan: (loan) => atomic(() => {
    const txId = loan.txId || loan.tx_id || null;
    if (txId) {
      const existing = db.prepare('SELECT * FROM loans WHERE tx_id = ?').get(txId);
      if (existing) return mapLoanRow(existing);
    }
    let id = loan.id;
    if (!id || String(id).length < 10 || db.prepare('SELECT id FROM loans WHERE id = ?').get(id)) {
      id = generateSecureId('LN');
    }
    const createdAt = loan.createdAt || new Date().toISOString().split('T')[0];
    const rate = Number(loan.exchangeRate) > 0 ? Number(loan.exchangeRate) : currentRate();
    const currency = loan.currency === 'USD' ? 'USD' : 'IQD';
    const amount = roundMoney(loan.amount, currency);
    const rem = roundMoney(loan.remainingAmount !== undefined ? loan.remainingAmount : amount, currency) || 0;
    const st = rem < CLOSE_TOLERANCE ? 'paid' : 'active';
    const direction = (loan.direction === 'given') ? 'given' : 'borrowed';
    const accountId = loan.accountId || loan.account_id || 'fib';
    if (direction === 'given') {
      assertSufficientFunds(accountId, computeAmountIQD(amount, currency, rate), {
        originalAmount: amount,
        currency,
        exchangeRate: rate
      });
    }
    db.prepare(`
      INSERT INTO loans (id, direction, partner, person_name, amount, currency, exchange_rate, account_id, remaining_amount, status, date, notes, tx_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, direction, loan.partner || 'Staff', (loan.personName || loan.person_name || '').trim(), amount, currency, rate,
      accountId, rem, st, loan.date || new Date().toISOString(), loan.notes || '', txId, createdAt
    );
    return mapLoanRow(db.prepare('SELECT * FROM loans WHERE id = ?').get(id));
  }),

  // Creates the loan AND its ledger transaction in one SQLite transaction.
  createLoanWithTransaction: (loan, createdBy) => atomic(() => {
    const direction = loan.direction === 'given' ? 'given' : (loan.direction === 'borrowed' ? 'borrowed' : null);
    if (!direction) throw new LedgerError('Invalid loan direction.');
    const accountId = loan.accountId || 'fib';
    if (!VALID_ACCOUNTS.includes(accountId)) throw new LedgerError('Invalid account specified.');
    const currency = loan.currency === 'USD' ? 'USD' : 'IQD';
    const amount = roundMoney(loan.amount, currency);
    if (!Number.isFinite(amount) || amount <= 0) throw new LedgerError('Amount must be a number greater than 0.');
    const rate = Number(loan.exchangeRate) > 0 ? Number(loan.exchangeRate) : currentRate();
    const reqIQD = computeAmountIQD(amount, currency, rate);
    if (direction === 'given') {
      assertSufficientFunds(accountId, reqIQD, {
        originalAmount: amount,
        currency,
        exchangeRate: rate
      });
    }
    const date = loan.date || new Date().toISOString();
    const notes = loan.notes || '';
    const txId = generateSecureId('TX');
    let id = loan.id;
    if (!id || String(id).length < 10 || db.prepare('SELECT id FROM loans WHERE id = ?').get(id)) id = generateSecureId('LN');
    db.prepare(`
      INSERT INTO loans (id, direction, partner, person_name, amount, currency, exchange_rate, account_id, remaining_amount, status, date, notes, tx_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
    `).run(id, direction, loan.partner || 'Staff', (loan.personName || '').trim(), amount, currency, rate, accountId, amount, date, notes, txId, new Date().toISOString().split('T')[0]);
    const transaction = module.exports._insertTxRow({
      id: txId,
      type: direction === 'borrowed' ? 'income' : 'withdrawal',
      accountId, toAccountId: null, amount, currency, exchangeRate: rate, amountIQD: reqIQD,
      category: direction === 'borrowed' ? 'Company Loan (Taken)' : 'Company Loan (Given)',
      partner: loan.partner || '', notes, refNumber: loan.refNumber || '', date
    }, createdBy);
    return { loan: mapLoanRow(db.prepare('SELECT * FROM loans WHERE id = ?').get(id)), transaction };
  }),

  // Edits a loan and keeps its linked transaction in step (amount, currency, rate, IQD value, account...).
  updateLoan: (id, updates) => atomic(() => {
    const existing = db.prepare('SELECT * FROM loans WHERE id = ?').get(id);
    if (!existing) throw new LedgerError('Loan not found.', 404);
    const u = updates || {};
    const pick = (k, fallback) => (u[k] !== undefined && u[k] !== null ? u[k] : fallback);
    const direction = pick('direction', existing.direction) === 'given' ? 'given' : 'borrowed';
    const currency = pick('currency', existing.currency || 'IQD') === 'USD' ? 'USD' : 'IQD';
    const accountId = pick('accountId', existing.account_id);
    if (!VALID_ACCOUNTS.includes(accountId)) throw new LedgerError('Invalid account specified.');
    const amount = roundMoney(pick('amount', existing.amount), currency);
    if (!Number.isFinite(amount) || amount <= 0) throw new LedgerError('Amount must be a number greater than 0.');
    const rate = Number(u.exchangeRate) > 0 ? Number(u.exchangeRate) : (Number(existing.exchange_rate) || currentRate());
    const repCount = db.prepare('SELECT COUNT(*) AS c FROM loan_repayments WHERE loan_id = ?').get(id).c;
    const oldCurrency = existing.currency || 'IQD';
    if (currency !== oldCurrency && repCount > 0) {
      throw new LedgerError('The currency of a loan that already has repayments cannot be changed.');
    }

    // Remaining is always derived on the server (client values are ignored)
    let remaining;
    if (currency !== oldCurrency) remaining = amount;
    else remaining = roundMoney(Number(existing.remaining_amount) + (amount - Number(existing.amount)), currency);
    if (!(remaining >= CLOSE_TOLERANCE)) remaining = 0;
    const status = remaining === 0 ? 'paid' : 'active';

    const linkedTx = existing.tx_id ? db.prepare('SELECT * FROM transactions WHERE id = ?').get(existing.tx_id) : null;
    if (existing.tx_id && !linkedTx) {
      const moneyChanged = amount !== roundMoney(existing.amount, oldCurrency) || currency !== oldCurrency
        || (currency === 'USD' && rate !== (Number(existing.exchange_rate) || rate)) || accountId !== existing.account_id || direction !== existing.direction;
      if (moneyChanged) throw new LedgerError(MISSING_LOAN_TX_MSG, 409, { code: 'LOAN_ENTRY_MISSING' });
    }
    const newIQD = computeAmountIQD(amount, currency, rate);
    if (direction === 'given') {
      assertSufficientFunds(accountId, newIQD, {
        excludeTxIds: linkedTx ? [linkedTx.id] : [],
        originalAmount: amount,
        currency,
        exchangeRate: rate
      });
    }

    const partner = pick('partner', existing.partner);
    const personName = String(pick('personName', existing.person_name) || '').trim();
    const date = pick('date', existing.date);
    const notes = pick('notes', existing.notes);
    db.prepare(`
      UPDATE loans
      SET direction = ?, partner = ?, person_name = ?, amount = ?, currency = ?, exchange_rate = ?, account_id = ?, remaining_amount = ?, status = ?, date = ?, notes = ?
      WHERE id = ?
    `).run(direction, partner, personName, amount, currency, rate, accountId, remaining, status, date, notes, id);

    let transaction = null;
    if (linkedTx) {
      db.prepare(`
        UPDATE transactions
        SET type = ?, account_id = ?, to_account_id = NULL, amount = ?, currency = ?, exchange_rate = ?, amount_iqd = ?, category = ?, partner = ?, notes = ?, date = ?
        WHERE id = ?
      `).run(
        direction === 'borrowed' ? 'income' : 'withdrawal', accountId, amount, currency, rate, newIQD,
        direction === 'borrowed' ? 'Company Loan (Taken)' : 'Company Loan (Given)', partner || '', notes || '', date, linkedTx.id
      );
      transaction = mapTxRow(db.prepare('SELECT * FROM transactions WHERE id = ?').get(linkedTx.id));
    }
    return { loan: mapLoanRow(db.prepare('SELECT * FROM loans WHERE id = ?').get(id)), transaction };
  }),

  // Deletes a loan, its own transaction, its repayments and their transactions (one SQLite transaction)
  deleteLoan: (id) => atomic(() => {
    const loan = db.prepare('SELECT * FROM loans WHERE id = ?').get(id);
    if (!loan) throw new LedgerError('Loan not found.', 404);
    if (loanTxMissing(loan)) throw new LedgerError(MISSING_LOAN_TX_MSG, 409, { code: 'LOAN_ENTRY_MISSING' });
    const reps = db.prepare('SELECT id, tx_id FROM loan_repayments WHERE loan_id = ?').all(id);
    const delTx = db.prepare('DELETE FROM transactions WHERE id = ?');
    const removedTxIds = [];
    reps.forEach(r => { if (r.tx_id) { delTx.run(r.tx_id); removedTxIds.push(r.tx_id); } });
    db.prepare('DELETE FROM loan_repayments WHERE loan_id = ?').run(id);
    if (loan.tx_id) { delTx.run(loan.tx_id); removedTxIds.push(loan.tx_id); }
    db.prepare('DELETE FROM loans WHERE id = ?').run(id);
    return { removedTxIds, removedRepaymentIds: reps.map(r => r.id) };
  }),

  clearAllLoans: () => {
    db.prepare('DELETE FROM loans').run();
    db.prepare('DELETE FROM loan_repayments').run();
    return true;
  },

  // Loan Repayments (Newest First with deterministic created_at & id tie-breakers)
  getAllLoanRepayments: () => {
    return db.prepare('SELECT * FROM loan_repayments ORDER BY date DESC, created_at DESC, id DESC').all().map(r => ({
      id: r.id,
      loanId: r.loan_id,
      personName: r.person_name,
      partner: r.partner,
      amount: r.amount,
      currency: r.currency || 'IQD',
      exchangeRate: r.exchange_rate || 1500,
      amountIQD: r.amount_iqd,
      accountId: r.account_id,
      date: r.date,
      notes: r.notes,
      txId: r.tx_id,
      createdAt: r.created_at
    }));
  },

  // Reads remaining, validates, inserts repayment + its transaction and decrements the loan, all atomically & idempotently.
  createLoanRepayment: (rep, createdBy) => atomic(() => {
    const loan = db.prepare('SELECT * FROM loans WHERE id = ?').get(rep.loanId);
    if (!loan) throw new LedgerError('Loan not found.', 404);
    const currency = loan.currency || 'IQD';
    if (!VALID_ACCOUNTS.includes(rep.accountId)) throw new LedgerError('Invalid account specified.');
    let amount = roundMoney(rep.amount, currency);
    if (!Number.isFinite(amount) || amount <= 0) throw new LedgerError('Repayment amount must be greater than 0.');

    const date = rep.date || new Date().toISOString();
    const notes = rep.notes || '';
    const idempotencyKey = rep.idempotencyKey ? String(rep.idempotencyKey).trim() : '';

    // 1. Idempotency check by explicit key (prevents duplicate repayments on double-click / retry)
    if (idempotencyKey) {
      const existingByKey = db.prepare('SELECT * FROM loan_repayments WHERE idempotency_key = ?').get(idempotencyKey);
      if (existingByKey) {
        const existingTx = existingByKey.tx_id ? db.prepare('SELECT * FROM transactions WHERE id = ?').get(existingByKey.tx_id) : null;
        return {
          repayment: mapRepRow(existingByKey),
          transaction: existingTx ? mapTxRow(existingTx) : null,
          loan: mapLoanRow(loan),
          duplicate: true
        };
      }
    }

    // 2. Fallback rapid-duplicate protection when identical repayment request arrives twice within 15 seconds
    const recentCutoff = new Date(Date.now() - 15000).toISOString();
    const recentDuplicate = db.prepare(`
      SELECT * FROM loan_repayments
      WHERE loan_id = ? AND amount = ? AND account_id = ? AND date = ? AND COALESCE(notes, '') = ? AND created_at >= ?
      ORDER BY created_at DESC LIMIT 1
    `).get(loan.id, amount, rep.accountId, date, notes, recentCutoff);
    if (recentDuplicate && (!idempotencyKey || !recentDuplicate.idempotency_key || recentDuplicate.idempotency_key === idempotencyKey)) {
      const existingTx = recentDuplicate.tx_id ? db.prepare('SELECT * FROM transactions WHERE id = ?').get(recentDuplicate.tx_id) : null;
      return {
        repayment: mapRepRow(recentDuplicate),
        transaction: existingTx ? mapTxRow(existingTx) : null,
        loan: mapLoanRow(loan),
        duplicate: true
      };
    }

    const remaining = Number(loan.remaining_amount) || 0;
    if (loan.status === 'paid' || remaining < CLOSE_TOLERANCE) {
      throw new LedgerError('This loan is already fully settled.', 409);
    }
    if (amount - remaining > CLOSE_TOLERANCE) {
      throw new LedgerError(`Repayment cannot exceed the remaining loan balance (${roundMoney(remaining, currency)} ${currency}).`, 409);
    }
    if (amount > remaining) amount = roundMoney(remaining, currency);
    let newRemaining = roundMoney(remaining - amount, currency);
    if (!(newRemaining >= CLOSE_TOLERANCE)) newRemaining = 0;
    const status = newRemaining === 0 ? 'paid' : 'active';

    const rate = Number(loan.exchange_rate) || currentRate();
    const amountIQD = computeAmountIQD(amount, currency, rate);
    const isBorrowed = loan.direction === 'borrowed';
    if (isBorrowed) {
      // Company is paying money out of rep.accountId to repay a borrowed loan — enforce strict sufficient balance!
      assertSufficientFunds(rep.accountId, amountIQD, {
        originalAmount: amount,
        currency,
        exchangeRate: rate
      });
    }
    const transaction = module.exports._insertTxRow({
      type: isBorrowed ? 'expense' : 'income',
      accountId: rep.accountId, toAccountId: null, amount, currency, exchangeRate: rate, amountIQD,
      category: isBorrowed ? 'Partner Loan Repayment' : 'Company Loan Repayment',
      partner: loan.partner || '', notes, refNumber: rep.refNumber || '', date
    }, createdBy);

    let id = rep.id;
    if (!id || String(id).length < 10 || db.prepare('SELECT id FROM loan_repayments WHERE id = ?').get(id)) id = generateSecureId('REP');
    db.prepare(`
      INSERT INTO loan_repayments (id, loan_id, person_name, partner, amount, currency, exchange_rate, amount_iqd, account_id, date, notes, tx_id, created_at, idempotency_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, loan.id, loan.person_name, loan.partner, amount, currency, rate, amountIQD, rep.accountId, date, notes, transaction.id, new Date().toISOString(), idempotencyKey || null);
    db.prepare('UPDATE loans SET remaining_amount = ?, status = ? WHERE id = ?').run(newRemaining, status, loan.id);

    return {
      repayment: mapRepRow(db.prepare('SELECT * FROM loan_repayments WHERE id = ?').get(id)),
      transaction,
      loan: mapLoanRow(db.prepare('SELECT * FROM loans WHERE id = ?').get(loan.id)),
      duplicate: false
    };
  }),

  deleteLoanRepayment: (id) => atomic(() => {
    const rep = db.prepare('SELECT * FROM loan_repayments WHERE id = ?').get(id);
    if (!rep) throw new LedgerError('Repayment not found.', 404);
    let loanOut = null;
    const loan = db.prepare('SELECT * FROM loans WHERE id = ?').get(rep.loan_id);
    if (loan) {
      const currency = loan.currency || 'IQD';
      const newRemaining = Math.min(Number(loan.amount), roundMoney(Number(loan.remaining_amount) + Number(rep.amount), currency));
      const newStatus = newRemaining >= CLOSE_TOLERANCE ? 'active' : 'paid';
      db.prepare('UPDATE loans SET remaining_amount = ?, status = ? WHERE id = ?').run(newRemaining, newStatus, loan.id);
      loanOut = mapLoanRow(db.prepare('SELECT * FROM loans WHERE id = ?').get(loan.id));
    }
    if (rep.tx_id) db.prepare('DELETE FROM transactions WHERE id = ?').run(rep.tx_id);
    db.prepare('DELETE FROM loan_repayments WHERE id = ?').run(id);
    return { loan: loanOut, removedTxId: rep.tx_id || null };
  }),

  clearAllLoanRepayments: () => {
    db.prepare('DELETE FROM loan_repayments').run();
    return true;
  },

  // Balances
  getOpeningBalances: () => {
    const rows = db.prepare('SELECT account_id, amount FROM opening_balances').all();
    const balances = { fib: 0, cihan: 0, qi: 0, hyperpost: 0, cash: 0 };
    rows.forEach(r => { balances[r.account_id] = r.amount; });
    return balances;
  },

  setOpeningBalances: (balances) => {
    const updateStmt = db.prepare('INSERT OR REPLACE INTO opening_balances (account_id, amount, updated_at) VALUES (?, ?, ?)');
    const now = new Date().toISOString();
    const accounts = ['fib', 'cihan', 'qi', 'hyperpost', 'cash'];
    let norm = balances || {};
    if (Array.isArray(balances)) {
      norm = {};
      balances.forEach(b => {
        const id = (b.accountId || b.account_id || b.account || '').toLowerCase();
        if (id) norm[id] = Number(b.amount || 0);
      });
    }
    accounts.forEach(acc => {
      const val = norm && norm[acc] !== undefined ? Number(norm[acc]) : 0;
      updateStmt.run(acc, val, now);
    });
    return balances;
  },

  // Centralized System Settings & Exchange Rate Operations (Fixes W-C1)
  getExchangeRate: () => {
    const row = db.prepare("SELECT value FROM system_settings WHERE key = 'exchange_rate'").get();
    return row ? Number(row.value) || 1500 : 1500;
  },

  setExchangeRate: (rate) => {
    const num = Number(rate) || 1500;
    const nowIso = new Date().toISOString();
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('exchange_rate', ?, ?)").run(String(num), nowIso);
    return num;
  },

  // Backup & Restore System
  createBackup: () => {
    const timestamp = new Date().toISOString();
    const transactions = module.exports.getAllTransactions();
    const openingBalances = module.exports.getOpeningBalances();
    const loans = module.exports.getAllLoans();
    const loanRepayments = module.exports.getAllLoanRepayments();
    const users = db.prepare('SELECT id, name, username, phone, role, partner, active, created_at FROM users').all();
    const exchangeRate = module.exports.getExchangeRate();
    const categoriesRow = db.prepare("SELECT value FROM system_settings WHERE key = 'categories'").get();
    let categories = null;
    if (categoriesRow) {
      try { categories = JSON.parse(categoriesRow.value); } catch (_) {}
    }
    
    return {
      version: '2.5.0',
      system: 'Order Center ERP',
      exportedAt: timestamp,
      exchangeRate,
      transactions,
      openingBalances,
      loans,
      loanRepayments,
      users,
      categories
    };
  },

  // Robust atomic restore with pre-validation, safety snapshot, envelope unwrapping, and transaction rollback
  restoreBackup: (data, options = {}) => {
    if (!data || typeof data !== 'object') throw new Error('Invalid backup data payload.');
    const allowEmpty = options.allowEmpty === true || data.allowEmpty === true;

    // Auto-unwrap envelope if backup is nested in { backup: ... } or { data: ... }
    if (data.backup && typeof data.backup === 'object') {
      data = data.backup;
    } else if (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
      data = data.data;
    }

    // Pre-validation to prevent wiping the ledger with corrupt or empty backup files
    const hasTxs = Array.isArray(data.transactions);
    const hasBalances = data.openingBalances && typeof data.openingBalances === 'object';
    const hasLoans = Array.isArray(data.loans);
    const loanReps = data.loanRepayments || data.loan_repayments;
    const hasLoanReps = Array.isArray(loanReps);
    const hasUsers = Array.isArray(data.users);

    if (!hasTxs && !hasBalances && !hasLoans && !hasLoanReps && !hasUsers) {
      throw new Error('Backup payload contains no recognized ERP records (transactions, balances, or loans). Restore aborted to protect existing data.');
    }

    // Empty-backup protection: an empty (or missing) transactions AND loans list would wipe the ledger.
    const txCount = hasTxs ? data.transactions.length : 0;
    const loanCount = hasLoans ? data.loans.length : 0;
    if (!allowEmpty && txCount === 0 && loanCount === 0) {
      const err = new Error('This backup has no transactions and no loans. Restore refused to protect existing data (send allowEmpty: true to restore an empty ledger on purpose).');
      err.status = 400;
      err.code = 'EMPTY_BACKUP';
      throw err;
    }
    // Never replace a table with an empty list unless explicitly allowed
    // When transactions are replaced, loans and repayments that are present (even empty) are replaced too,
    // so no loan or repayment is left pointing at a deleted transaction.
    const replaceTxs = hasTxs && (data.transactions.length > 0 || allowEmpty);
    const replaceLoans = hasLoans && (data.loans.length > 0 || allowEmpty || replaceTxs);
    const replaceLoanReps = hasLoanReps && (loanReps.length > 0 || allowEmpty || replaceTxs || replaceLoans);

    // Safety Snapshot: Always write pre-restore safety copy to disk before making any changes
    try {
      const safetySnapshot = module.exports.createBackup();
      const backupsDir = path.join(dataDir, 'backups');
      if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
      fs.writeFileSync(
        path.join(backupsDir, `ordercenter_prerestore_safety_${Date.now()}.json`),
        JSON.stringify(safetySnapshot, null, 2),
        'utf-8'
      );
    } catch (snapErr) {
      console.warn('[DB] Could not write pre-restore safety snapshot:', snapErr);
    }

    // Wrap entire restore inside an atomic SQLite transaction
    db.exec('BEGIN TRANSACTION');
    try {
      // 1. Restore opening balances if provided
      if (hasBalances) {
        module.exports.setOpeningBalances(data.openingBalances);
      }

      // 2. Restore transactions (supporting both camelCase and snake_case properties)
      if (replaceTxs) {
        db.prepare('DELETE FROM transactions').run();
        const insertTx = db.prepare(`
          INSERT INTO transactions (id, type, account_id, to_account_id, amount, currency, exchange_rate, amount_iqd, category, partner, notes, ref_number, date, created_at, created_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        data.transactions.forEach(tx => {
          const rate = Number(tx.exchangeRate !== undefined ? tx.exchangeRate : tx.exchange_rate) || 1500;
          const curr = tx.currency || 'IQD';
          const amtIQD = tx.amountIQD !== undefined ? Number(tx.amountIQD) : (tx.amount_iqd !== undefined ? Number(tx.amount_iqd) : (curr === 'USD' ? (Number(tx.amount) * rate) : Number(tx.amount)));
          insertTx.run(
            tx.id || generateSecureId('TX'),
            tx.type || 'income',
            tx.accountId || tx.account_id || 'fib',
            tx.toAccountId || tx.to_account_id || null,
            Number(tx.amount) || 0,
            curr,
            rate,
            amtIQD,
            tx.category || 'General Operations',
            tx.partner || 'Staff',
            tx.notes || '',
            tx.refNumber || tx.ref_number || '',
            tx.date || new Date().toISOString(),
            tx.createdAt || tx.created_at || new Date().toISOString(),
            tx.createdBy || tx.created_by || 'Wazham'
          );
        });
      }

      // 3. Restore loans safely
      if (replaceLoans) {
        db.prepare('DELETE FROM loans').run();
        const insertLoan = db.prepare(`
          INSERT INTO loans (id, direction, partner, person_name, amount, currency, exchange_rate, account_id, remaining_amount, status, date, notes, tx_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        data.loans.forEach(loan => {
          insertLoan.run(
            loan.id || generateSecureId('LN'),
            loan.direction || 'borrowed',
            loan.partner || 'Staff',
            loan.personName || loan.person_name || '',
            Number(loan.amount) || 0,
            loan.currency || 'IQD',
            Number(loan.exchangeRate !== undefined ? loan.exchangeRate : loan.exchange_rate) || 1500,
            loan.accountId || loan.account_id || 'fib',
            Number(loan.remainingAmount !== undefined ? loan.remainingAmount : (loan.remaining_amount !== undefined ? loan.remaining_amount : loan.amount)) || 0,
            loan.status || 'active',
            loan.date || new Date().toISOString(),
            loan.notes || '',
            loan.txId || loan.tx_id || null,
            loan.createdAt || loan.created_at || new Date().toISOString()
          );
        });
      }

      // 4. Restore loan repayments safely
      if (replaceLoanReps) {
        db.prepare('DELETE FROM loan_repayments').run();
        const insertRep = db.prepare(`
          INSERT INTO loan_repayments (id, loan_id, person_name, partner, amount, currency, exchange_rate, amount_iqd, account_id, date, notes, tx_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        loanReps.forEach(rep => {
          const rate = Number(rep.exchangeRate !== undefined ? rep.exchangeRate : rep.exchange_rate) || 1500;
          const curr = rep.currency || 'IQD';
          const amtIQD = rep.amountIQD !== undefined ? Number(rep.amountIQD) : (rep.amount_iqd !== undefined ? Number(rep.amount_iqd) : (curr === 'USD' ? (Number(rep.amount) * rate) : Number(rep.amount)));
          insertRep.run(
            rep.id || generateSecureId('REP'),
            rep.loanId || rep.loan_id,
            rep.personName || rep.person_name || '',
            rep.partner || 'Staff',
            Number(rep.amount) || 0,
            curr,
            rate,
            amtIQD,
            rep.accountId || rep.account_id || 'fib',
            rep.date || new Date().toISOString(),
            rep.notes || '',
            rep.txId || rep.tx_id || null,
            rep.createdAt || rep.created_at || new Date().toISOString()
          );
        });
      }

      // 5. Restore exchange rate if provided
      if (data.exchangeRate || data.exchange_rate) {
        module.exports.setExchangeRate(data.exchangeRate || data.exchange_rate);
      }

      // 6. Restore custom categories in system settings if provided
      if (data.categories) {
        const catStr = typeof data.categories === 'string' ? data.categories : JSON.stringify(data.categories);
        db.prepare("INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('categories', ?, ?)").run(catStr, new Date().toISOString());
      }

      // 7. Safely restore users: existing users keep their password, role and active flag
      //    (only name/partner are refreshed). Missing users are created DISABLED with a random,
      //    unusable password; an admin must reset their password and activate them.
      if (Array.isArray(data.users) && data.users.length > 0) {
        const updateUserStmt = db.prepare("UPDATE users SET name = ?, partner = ?, phone = CASE WHEN ? <> '' THEN ? ELSE phone END WHERE LOWER(username) = ?");
        const insertUserStmt = db.prepare(`
          INSERT INTO users (id, name, username, phone, password_hash, role, partner, active, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
        `);
        data.users.forEach(u => {
          const uname = (u.username || '').trim().toLowerCase();
          if (!uname) return;
          const restoredPhone = formatPhoneNumber(u.phone) || '';
          const existing = db.prepare('SELECT id FROM users WHERE LOWER(username) = ?').get(uname);
          if (existing) {
            updateUserStmt.run(u.name || uname, u.partner || 'Staff', restoredPhone, restoredPhone, uname);
          } else {
            let newId = u.id || generateSecureId('usr');
            if (db.prepare('SELECT id FROM users WHERE id = ?').get(newId)) newId = generateSecureId('usr');
            const unusableHash = '!disabled!' + crypto.randomBytes(32).toString('hex');
            insertUserStmt.run(
              newId,
              u.name || uname,
              uname,
              restoredPhone,
              unusableHash,
              u.role === 'admin' ? 'admin' : 'user',
              u.partner || 'Staff',
              u.created_at || u.createdAt || new Date().toISOString().split('T')[0]
            );
          }
        });
      }

      // Old-format backup without a repayments list: keep existing repayments only if none would be
      // left pointing at a loan or entry that is no longer there. Otherwise refuse (nothing is deleted).
      if (!hasLoanReps && (replaceTxs || replaceLoans)) {
        const orphans = db.prepare(`
          SELECT COUNT(*) AS c FROM loan_repayments r
          WHERE NOT EXISTS (SELECT 1 FROM loans l WHERE l.id = r.loan_id)
             OR (r.tx_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id = r.tx_id))
        `).get().c;
        if (orphans > 0) {
          const err = new Error(`This backup has no repayments list, and ${orphans} existing repayment(s) would point at loans or entries that the backup does not contain. Restore refused; nothing was changed. Use a backup that includes loanRepayments.`);
          err.status = 400;
          err.code = 'REPAYMENTS_WOULD_ORPHAN';
          throw err;
        }
      }

      db.exec('COMMIT');
      return true;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  },

  // Account Reconfirmation & Financial Audit Trail
  findAuditByIdempotencyKey: (key) => {
    const k = String(key || '').trim();
    if (!k) return null;
    return db.prepare('SELECT * FROM financial_audit_log WHERE idempotency_key = ?').get(k) || null;
  },

  recordConfirmationAudit: (entry = {}) => {
    const id = generateSecureId('AUD');
    const confirmedAt = entry.confirmedAt || new Date().toISOString();
    const idempotencyKey = entry.idempotencyKey ? String(entry.idempotencyKey).trim() : null;
    try {
      db.prepare(`
        INSERT INTO financial_audit_log (
          id, action_type, entity_id, tx_id, reference_number,
          confirmed_account_id, confirmed_to_account_id,
          previous_form_account_id, previous_form_to_account_id,
          amount, currency, exchange_rate, amount_iqd,
          balance_before, balance_after, to_balance_before, to_balance_after,
          partner, notes, confirmed_by, confirmed_at, idempotency_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        String(entry.actionType || 'transaction'),
        String(entry.entityId || ''),
        entry.txId || null,
        String(entry.referenceNumber || ''),
        String(entry.confirmedAccountId || ''),
        entry.confirmedToAccountId || null,
        entry.previousFormAccountId || null,
        entry.previousFormToAccountId || null,
        Number(entry.amount) || 0,
        entry.currency === 'USD' ? 'USD' : 'IQD',
        Number(entry.exchangeRate) > 0 ? Number(entry.exchangeRate) : null,
        Number(entry.amountIQD) || 0,
        entry.balanceBefore !== undefined ? Number(entry.balanceBefore) : null,
        entry.balanceAfter !== undefined ? Number(entry.balanceAfter) : null,
        entry.toBalanceBefore !== undefined ? Number(entry.toBalanceBefore) : null,
        entry.toBalanceAfter !== undefined ? Number(entry.toBalanceAfter) : null,
        String(entry.partner || ''),
        String(entry.notes || ''),
        String(entry.confirmedBy || 'Admin'),
        confirmedAt,
        idempotencyKey || null
      );
    } catch (err) {
      console.warn('[AUDIT] Could not write confirmation audit row:', err.message);
    }
    return id;
  },

  getConfirmationAuditLogs: (limit = 100) => {
    const lim = Math.min(500, Math.max(1, Number(limit) || 100));
    return db.prepare('SELECT * FROM financial_audit_log ORDER BY confirmed_at DESC LIMIT ?').all(lim);
  },

  // Super Admin Edit & Delete Audit Trail (preserves full pre-change / deleted snapshots)
  recordAdminAudit: (entry = {}) => {
    const id = generateSecureId('AAUD');
    const createdAt = entry.createdAt || new Date().toISOString();
    const safeJson = (val) => {
      try {
        return JSON.stringify(val === undefined ? null : val);
      } catch (_) {
        return '{}';
      }
    };
    try {
      db.prepare(`
        INSERT INTO admin_audit_log (
          id, admin_id, admin_name, admin_username,
          action_type, entity_type, entity_id,
          previous_values_json, updated_values_json, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        String(entry.adminId || 'unknown'),
        String(entry.adminName || 'Admin'),
        String(entry.adminUsername || ''),
        String(entry.actionType || 'edit'),
        String(entry.entityType || 'record'),
        String(entry.entityId || ''),
        safeJson(entry.previousValues || null),
        safeJson(entry.updatedValues || null),
        safeJson(entry.metadata || {}),
        createdAt
      );
    } catch (err) {
      console.warn('[ADMIN AUDIT] Could not write audit row:', err.message);
    }
    return id;
  },

  getAdminAuditLogs: ({ entityType = '', actionType = '', limit = 100 } = {}) => {
    const lim = Math.min(500, Math.max(1, Number(limit) || 100));
    const where = [];
    const params = [];
    if (entityType) {
      where.push('entity_type = ?');
      params.push(String(entityType));
    }
    if (actionType) {
      where.push('action_type = ?');
      params.push(String(actionType));
    }
    const sql = `SELECT * FROM admin_audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`;
    params.push(lim);
    return db.prepare(sql).all(...params).map(r => {
      const parse = (s) => { try { return JSON.parse(s); } catch (_) { return null; } };
      return {
        id: r.id,
        adminId: r.admin_id,
        adminName: r.admin_name,
        adminUsername: r.admin_username,
        actionType: r.action_type,
        entityType: r.entity_type,
        entityId: r.entity_id,
        previousValues: parse(r.previous_values_json),
        updatedValues: parse(r.updated_values_json),
        metadata: parse(r.metadata_json),
        createdAt: r.created_at
      };
    });
  }
};
