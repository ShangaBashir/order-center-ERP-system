const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Authentication Middleware
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }

  const token = authHeader.split(' ')[1];
  const user = db.getSessionUser(token);

  if (!user) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }

  req.user = user;
  req.token = token;
  next();
}

// Admin-Only Middleware (Strict check, no backdoor fallback)
function adminMiddleware(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Access denied. Administrator privileges required.' });
  }
  next();
}

// Pages older than this fix write loans/repayments in several separate calls and ignore errors.
// Every ledger write must come from the current page, which sends this header.
const CLIENT_VERSION_HEADER = 'x-erp-client';
const MIN_CLIENT_VERSION = 2;
const LOAN_CATEGORIES = ['company loan (taken)', 'company loan (given)', 'partner loan repayment', 'company loan repayment'];
const OUTDATED_PAGE_MSG = 'This page is out of date. Please reload the page and try again.';
function requireCurrentClient(req, res, next) {
  const v = Number(req.headers[CLIENT_VERSION_HEADER]) || 0;
  if (v >= MIN_CLIENT_VERSION) return next();
  if (req.method === 'POST' && (req.baseUrl + req.path).replace(/\/$/, '') === '/api/transactions') {
    const cat = String((req.body || {}).category || '').toLowerCase().trim();
    if (LOAN_CATEGORIES.includes(cat)) {
      return res.status(409).json({ error: 'Loan and repayment entries must be recorded from the loan screen. ' + OUTDATED_PAGE_MSG, code: 'OUTDATED_CLIENT' });
    }
  }
  return res.status(409).json({ error: OUTDATED_PAGE_MSG, code: 'OUTDATED_CLIENT' });
}
app.use(['/api/transactions', '/api/loans', '/api/loan-repayments', '/api/balances', '/api/system', '/api/settings/features'], (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  return requireCurrentClient(req, res, next);
});

// Login brute-force protection.
// Per visitor IP: 10 failures in 15 minutes -> that IP gets 429 until the window ends.
// Per username: after 5 failures only a short delay (never a lock), so nobody can lock 'admin' out.
// The real visitor IP is CF-Connecting-IP (set by Cloudflare) or the socket address; X-Forwarded-For is not trusted.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const ipFailures = new Map();
const userFailures = new Map();
function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  return (typeof cf === 'string' && cf.trim()) ? cf.trim() : (req.socket.remoteAddress || 'unknown');
}
function liveEntry(map, key, now) {
  const e = map.get(key);
  if (e && now - e.since > LOGIN_WINDOW_MS) { map.delete(key); return null; }
  return e || null;
}
function bumpFailure(map, key, now) {
  const e = liveEntry(map, key, now) || { count: 0, since: now };
  e.count++;
  map.set(key, e);
}
setInterval(() => {
  const now = Date.now();
  [ipFailures, userFailures].forEach(m => { for (const [k, e] of m) if (now - e.since > LOGIN_WINDOW_MS) m.delete(k); });
}, 60 * 1000).unref();

// ==========================================
// AUTHENTICATION ROUTES
// ==========================================

// Login (Fix E-C1: Removed GitHub master password backdoor; checks actual stored password hash)
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  const now = Date.now();
  const ip = clientIp(req);
  const uname = String(username || '').trim().toLowerCase();
  const ipRec = liveEntry(ipFailures, ip, now);
  if (ipRec && ipRec.count >= 10) {
    return res.status(429).json({ error: 'Too many failed sign-in attempts from this connection. Try again in 15 minutes.' });
  }
  const userRec = liveEntry(userFailures, uname, now);
  if (userRec && userRec.count >= 5) {
    await new Promise(r => setTimeout(r, 1500));
  }
  const noteFailure = () => {
    bumpFailure(ipFailures, ip, now);
    bumpFailure(userFailures, uname, now);
  };

  const user = db.getUserByUsername(username);
  if (!user) {
    noteFailure();
    return res.status(401).json({ error: 'Account not found. Please check your credentials.' });
  }

  if (!user.active) {
    return res.status(403).json({ error: 'This account has been deactivated by the administrator.' });
  }

  if (!db.passwordMatches(password, user.password_hash)) {
    noteFailure();
    return res.status(401).json({ error: 'Incorrect password. Please try again.' });
  }
  ipFailures.delete(ip);
  userFailures.delete(uname);

  const token = db.createSession(user.id);
  res.json({
    message: 'Sign in successful',
    token,
    user: {
      id: user.id,
      name: user.name,
      username: user.username,
      role: user.role,
      partner: user.partner
    }
  });
});

// Check Session / Current User
app.get('/api/auth/me', authMiddleware, (req, res) => {
  res.json({ user: req.user });
});

// Checks the CURRENT user's own password (rate limited). Returns null if ok, or { status, error }.
const verifyAttempts = new Map();
function checkCurrentUserPassword(req, password) {
  const key = req.user.id;
  const now = Date.now();
  const rec = verifyAttempts.get(key) || { count: 0, since: now };
  if (now - rec.since > 15 * 60 * 1000) { rec.count = 0; rec.since = now; }
  if (rec.count >= 10) return { status: 429, error: 'Too many wrong passwords. Try again in 15 minutes.' };
  if (!password) return { status: 400, error: 'Password is required.' };
  const full = db.getUserByUsername(req.user.username);
  if (!full || !db.passwordMatches(password, full.password_hash)) {
    rec.count++;
    verifyAttempts.set(key, rec);
    return { status: 401, error: 'Incorrect password.' };
  }
  verifyAttempts.delete(key);
  return null;
}

// Verify the CURRENT user's password (no new session is created)
app.post('/api/auth/verify-password', authMiddleware, (req, res) => {
  const fail = checkCurrentUserPassword(req, (req.body || {}).password);
  if (fail) return res.status(fail.status).json({ error: fail.error });
  res.json({ ok: true });
});

// Guard for bulk deletes: typed confirmation + current user's password + full DB snapshot first
function guardBulkDelete(req, res, label) {
  const body = req.body || {};
  if (body.confirm !== 'DELETE ALL') {
    res.status(400).json({ error: "Confirmation required: send { confirm: 'DELETE ALL' }.", code: 'CONFIRM_REQUIRED' });
    return null;
  }
  const fail = checkCurrentUserPassword(req, body.password);
  if (fail) { res.status(fail.status).json({ error: fail.error }); return null; }
  try {
    return db.snapshotDatabase(label);
  } catch (err) {
    console.error('[Snapshot Error]:', err);
    res.status(500).json({ error: 'Could not write a safety snapshot. Nothing was deleted. ' + err.message });
    return null;
  }
}

// Logout
app.post('/api/auth/logout', (req, res) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    db.deleteSession(token);
  }
  res.json({ message: 'Signed out successfully.' });
});

// ==========================================
// USER MANAGEMENT ROUTES (ADMIN ONLY)
// ==========================================

// Get All Users
app.get('/api/users', authMiddleware, adminMiddleware, (req, res) => {
  const users = db.getAllUsers();
  res.json({ users });
});

// Add New User (Role can be 'user' or 'admin')
app.post('/api/users', authMiddleware, adminMiddleware, (req, res) => {
  const { name, username, password, role, partner } = req.body;

  if (!name || !password) {
    return res.status(400).json({ error: 'Full name and password are required.' });
  }

  const generatedUsername = (username || name).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  let finalUsername = generatedUsername || ('usr_' + Date.now());

  let existing = db.getUserByUsername(finalUsername);
  let counter = 1;
  while (existing) {
    finalUsername = `${generatedUsername}${counter}`;
    existing = db.getUserByUsername(finalUsername);
    counter++;
  }

  const assignedRole = (role === 'admin') ? 'admin' : 'user';

  const newUser = db.createUser({
    name: name.trim(),
    username: finalUsername,
    password: password.trim(),
    role: assignedRole,
    partner: partner || 'Staff'
  });

  res.status(201).json({
    message: `User ${newUser.name} created successfully as ${assignedRole.toUpperCase()}.`,
    user: newUser
  });
});

// Toggle User Status
app.patch('/api/users/:id/status', authMiddleware, adminMiddleware, (req, res) => {
  const { id } = req.params;
  const { active } = req.body;

  if (id === req.user.id) {
    return res.status(400).json({ error: 'You cannot deactivate your own administrative account.' });
  }

  db.updateUserStatus(id, active);
  res.json({ message: `User status updated to ${active ? 'Active' : 'Suspended'}.` });
});

// Reset User Password
app.put('/api/users/:id/password', authMiddleware, adminMiddleware, (req, res) => {
  const { newPassword } = req.body;
  const user = db.getUserById(req.params.id);

  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }

  if (!newPassword || newPassword.length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters.' });
  }

  db.updateUserPassword(user.username, newPassword);
  res.json({ message: `Password for @${user.username} updated successfully.` });
});

// Delete User
app.delete('/api/users/:id', authMiddleware, adminMiddleware, (req, res) => {
  const { id } = req.params;

  if (id === req.user.id) {
    return res.status(400).json({ error: 'You cannot delete your own account while signed in.' });
  }

  db.deleteUser(id);
  res.json({ message: 'User account removed.' });
});

// ==========================================
// TRANSACTIONS ROUTES
// ==========================================

// Get All Transactions
app.get('/api/transactions', authMiddleware, (req, res) => {
  const transactions = db.getAllTransactions();
  res.json({ transactions });
});

function sendLedgerError(res, err, fallback) {
  const status = err && err.status ? err.status : 400;
  const body = { error: (err && err.message) || fallback };
  if (err && err.code) body.code = err.code;
  if (status >= 500) console.error('[Ledger Error]:', err);
  res.status(status).json(body);
}

// Create Transaction (Admin only: the UI only lets admins record money movements)
app.post('/api/transactions', authMiddleware, adminMiddleware, (req, res) => {
  const tx = req.body || {};
  if (!tx.type || !tx.accountId || tx.amount === undefined || tx.amount === null || tx.amount === '') {
    return res.status(400).json({ error: 'Missing required transaction fields.' });
  }
  try {
    const created = db.createTransaction(tx, req.user.name);
    res.status(201).json({ message: 'Transaction logged.', transaction: created });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to create transaction.');
  }
});

// Update Transaction (Admin only; amountIQD always recomputed on the server)
app.put('/api/transactions/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const updated = db.updateTransaction(req.params.id, req.body || {});
    res.json({ message: 'Transaction updated.', transaction: updated });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to update transaction.');
  }
});

// Delete Transaction (Admin only; loan/repayment transactions must be removed via the loan)
app.delete('/api/transactions/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    db.deleteTransaction(req.params.id);
    res.json({ message: 'Transaction removed.' });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to delete transaction.');
  }
});

// Clear All Transactions (Admin Only)
app.post('/api/transactions/clear-all', authMiddleware, adminMiddleware, (req, res) => {
  const snapshot = guardBulkDelete(req, res, 'preclear_transactions');
  if (!snapshot) return;
  db.clearAllTransactions();
  res.json({ message: 'All transaction records cleared.', snapshot: path.basename(snapshot) });
});

// ==========================================
// OPENING BALANCES ROUTES
// ==========================================

// Get Opening Balances
app.get('/api/balances', authMiddleware, (req, res) => {
  const balances = db.getOpeningBalances();
  res.json({ balances });
});

// Current account balances as computed by the server (same rules as the screen)
app.get('/api/balances/current', authMiddleware, (req, res) => {
  res.json({ balances: db.allAccountBalances() });
});

// Update Opening Balances (Admin Only)
app.put('/api/balances', authMiddleware, adminMiddleware, (req, res) => {
  const balances = req.body;
  db.setOpeningBalances(balances);
  res.json({ message: 'Opening balances saved.', balances });
});

// Centralized Exchange Rate Routes (Fixes W-C1: same rate across customers, staff, admins)
app.get('/api/settings/exchange-rate', (req, res) => {
  res.json({ exchangeRate: db.getExchangeRate() });
});

app.put('/api/settings/exchange-rate', authMiddleware, adminMiddleware, (req, res) => {
  const rate = Number(req.body.exchangeRate) || Number(req.body.rate);
  if (!rate || rate <= 0) {
    return res.status(400).json({ error: 'Valid positive exchange rate is required.' });
  }
  const updated = db.setExchangeRate(rate);
  res.json({ message: 'Exchange rate updated successfully across entire system.', exchangeRate: updated });
});

app.post('/api/settings/exchange-rate', authMiddleware, adminMiddleware, (req, res) => {
  const rate = Number(req.body.exchangeRate) || Number(req.body.rate);
  if (!rate || rate <= 0) {
    return res.status(400).json({ error: 'Valid positive exchange rate is required.' });
  }
  const updated = db.setExchangeRate(rate);
  res.json({ message: 'Exchange rate updated successfully across entire system.', exchangeRate: updated });
});

// ==========================================
// LOANS & DEBTS ROUTES
// ==========================================

// Get All Loans
app.get('/api/loans', authMiddleware, (req, res) => {
  const loans = db.getAllLoans();
  res.json({ loans });
});

// Create Loan (Admin only). With { withTransaction: true } the loan and its ledger
// transaction are created together in one SQLite transaction.
app.post('/api/loans', authMiddleware, adminMiddleware, (req, res) => {
  const loan = req.body || {};
  if (!loan.direction || !loan.partner || !loan.amount) {
    return res.status(400).json({ error: 'Missing required loan fields.' });
  }

  const personName = (loan.personName || '').trim();
  const allowAdditional = loan.allowAdditional || loan.isAdditional || loan.borrowMore;
  if (personName && !allowAdditional) {
    const existingLoans = db.getAllLoans();
    const hasSameName = existingLoans.some(
      l => (l.personName || '').trim().toLowerCase() === personName.toLowerCase()
    );
    if (hasSameName) {
      return res.status(400).json({
        error: `There is another one with that name (${personName})`,
        canBorrowMore: true
      });
    }
  }

  try {
    if (loan.withTransaction) {
      const result = db.createLoanWithTransaction(loan, req.user.name);
      return res.status(201).json({ message: 'Loan record logged.', loan: result.loan, transaction: result.transaction });
    }
    // Legacy path (loan record only). Same balance rule as before.
    if (loan.direction === 'given') {
      const rate = Number(loan.exchangeRate) || db.getExchangeRate();
      const curr = loan.currency === 'USD' ? 'USD' : 'IQD';
      const reqIQD = db.computeAmountIQD(loan.amount, curr, rate);
      const accountId = loan.accountId || 'fib';
      if (!db.VALID_ACCOUNTS.includes(accountId)) return res.status(400).json({ error: 'Invalid account specified.' });
      const accBalance = db.accountBalance(accountId);
      if (reqIQD > accBalance) {
        return res.status(400).json({
          error: `Not enough money in ${accountId.toUpperCase()} card/cash (Available: IQD ${Math.round(accBalance).toLocaleString()}, Requested: IQD ${Math.round(reqIQD).toLocaleString()}). Wazham or Sarwar cannot ask for this loan.`
        });
      }
    }
    if (!(Number(loan.amount) > 0)) return res.status(400).json({ error: 'Amount must be a number greater than 0.' });
    const created = db.createLoan(loan);
    res.status(201).json({ message: 'Loan record logged.', loan: created });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to create loan.');
  }
});

// Update Loan (Admin only). Linked transaction is updated in the same SQLite transaction.
app.put('/api/loans/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const result = db.updateLoan(req.params.id, req.body || {});
    res.json({ message: 'Loan record updated.', loan: result.loan, transaction: result.transaction });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to update loan.');
  }
});

// Delete Loan (Admin only). Removes its transaction, repayments and their transactions atomically.
app.delete('/api/loans/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const result = db.deleteLoan(req.params.id);
    res.json({ message: 'Loan record removed.', ...result });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to delete loan.');
  }
});

// Clear All Loans (Admin Only)
app.post('/api/loans/clear-all', authMiddleware, adminMiddleware, (req, res) => {
  const snapshot = guardBulkDelete(req, res, 'preclear_loans');
  if (!snapshot) return;
  db.clearAllLoans();
  res.json({ message: 'All loan records cleared.', snapshot: path.basename(snapshot) });
});

// ==========================================
// LOAN REPAYMENTS ROUTES (INSTALLMENTS)
// ==========================================

// Get All Loan Repayments
app.get('/api/loan-repayments', authMiddleware, (req, res) => {
  const repayments = db.getAllLoanRepayments();
  res.json({ repayments });
});

// Create Loan Repayment (Admin only). Server reads remaining, rejects over-repayment,
// inserts the repayment + its transaction and decrements the loan in one SQLite transaction.
app.post('/api/loan-repayments', authMiddleware, adminMiddleware, (req, res) => {
  const rep = req.body || {};
  if (!rep.loanId || !rep.amount || !rep.accountId) {
    return res.status(400).json({ error: 'Missing required repayment fields.' });
  }
  if (rep.txId) {
    // Old page version that also writes its own transaction and remaining amount
    return res.status(409).json({ error: 'This page is out of date. Please reload the page and try again.' });
  }
  try {
    const result = db.createLoanRepayment(rep, req.user.name);
    res.status(201).json({ message: 'Repayment logged.', ...result });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to record repayment.');
  }
});

// Delete Loan Repayment (Admin only). Restores the loan's remaining amount and removes its transaction.
app.delete('/api/loan-repayments/:id', authMiddleware, adminMiddleware, (req, res) => {
  if (!db.getFeatures().feature_delete_repayment) {
    return res.status(403).json({ error: 'Deleting repayments is switched off by the owner.', code: 'FEATURE_DISABLED' });
  }
  try {
    const result = db.deleteLoanRepayment(req.params.id);
    res.json({ message: 'Repayment record removed.', ...result });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to delete repayment.');
  }
});

// ==========================================
// FEATURE SWITCHES (owner controls; default ON for small changes)
// ==========================================
app.get('/api/settings/features', authMiddleware, (req, res) => {
  res.json({ features: db.getFeatures() });
});

app.put('/api/settings/features', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const { key, enabled } = req.body || {};
    res.json({ features: db.setFeature(key, !!enabled) });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to update feature switch.');
  }
});

// Full system reset (Admin only): confirmation + password + snapshot, then one atomic step
app.post('/api/system/reset', authMiddleware, adminMiddleware, (req, res) => {
  const snapshot = guardBulkDelete(req, res, 'prereset_all');
  if (!snapshot) return;
  try {
    db.resetEverything();
    res.json({ message: 'System reset to zero.', snapshot: path.basename(snapshot) });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to reset the system.');
  }
});

// ==========================================
// BACKUP & RESTORE ROUTES (ADMIN ONLY)
// ==========================================

// Create & Download Full Backup JSON Payload (Admin Protected)
app.get('/api/backup', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const backup = db.createBackup();
    res.json({
      message: 'Backup created successfully.',
      backup
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create backup: ' + err.message });
  }
});

// Direct Download Attachment Endpoint for Browser (Admin Protected)
app.get('/api/backup/download', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const backup = db.createBackup();
    const dateStr = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `ordercenter_erp_backup_${dateStr}.json`;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(JSON.stringify(backup, null, 2));
  } catch (err) {
    res.status(500).json({ error: 'Failed to download backup: ' + err.message });
  }
});

// Restore Database from Backup Payload (Admin Protected)
app.post('/api/restore', authMiddleware, adminMiddleware, (req, res) => {
  try {
    let backupData = req.body;
    if (!backupData || typeof backupData !== 'object') {
      return res.status(400).json({ error: 'Invalid backup data provided.' });
    }

    // Unwrap if wrapped in { backup: ... } or { data: ... }
    if (backupData.backup && typeof backupData.backup === 'object') {
      backupData = backupData.backup;
    } else if (backupData.data && typeof backupData.data === 'object' && !Array.isArray(backupData.data)) {
      backupData = backupData.data;
    }

    db.restoreBackup(backupData, { allowEmpty: req.body.allowEmpty === true || backupData.allowEmpty === true });
    res.json({ message: 'System database restored successfully from backup.' });
  } catch (err) {
    console.error('[API Restore Error]:', err.message);
    const body = { error: 'Failed to restore database: ' + err.message };
    if (err.code) body.code = err.code;
    res.status(err.status || 500).json(body);
  }
});

// Fallback to frontend index.html for SPA routing
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Global JSON Error Handler (Guarantees JSON error response instead of HTML)
app.use((err, req, res, next) => {
  console.error('[Global Server Error Handler]:', err);
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    error: err.message || 'An unexpected error occurred on the server.'
  });
});

// Start Express Server
app.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`Order Center ERP Server is running on port ${PORT}`);
  console.log(`Web Portal URL: http://localhost:${PORT}`);
  console.log(`Administrator: Wazham (username: admin)`);
  console.log(`SQLite Database: ${path.join(__dirname, 'data', 'ordercenter.db')}`);
  console.log(`====================================================`);
});
