const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const { createWhatsAppService } = require('./whatsapp');
const {
  buildAccountStatement,
  renderStatementPdf,
  renderPartnersReportPdf,
  renderAnalyticsReportPdf,
  getPdfHealth,
  closePdfBrowser
} = require('./statements');
const { createSandboxIntegrationRouter } = require('./sandboxIntegration');
const wa = createWhatsAppService(db);

function readTxSnapshot(id) {
  const t = db.db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
  if (!t) return null;
  return {
    id: t.id,
    type: t.type,
    accountId: t.account_id,
    toAccountId: t.to_account_id,
    amount: t.amount,
    currency: t.currency || 'IQD',
    exchangeRate: t.exchange_rate || 1500,
    amountIQD: t.amount_iqd,
    category: t.category,
    partner: t.partner,
    notes: t.notes,
    refNumber: t.ref_number,
    date: t.date,
    createdAt: t.created_at,
    createdBy: t.created_by
  };
}

function readLoanSnapshot(id) {
  const l = db.db.prepare('SELECT * FROM loans WHERE id = ?').get(id);
  if (!l) return null;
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

function readRepSnapshot(id) {
  const r = db.db.prepare('SELECT * FROM loan_repayments WHERE id = ?').get(id);
  if (!r) return null;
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

function sumBalances(b) {
  return Object.values(b || {}).reduce((acc, v) => acc + (Number(v) || 0), 0);
}

function fireWhatsApp(fn) {
  // Switch: App Sections -> WhatsApp alerts (off: nothing is sent, no notification rows are written)
  try { if (!db.getFeatures().feature_whatsapp_alerts) return; } catch (_) { return; }
  try {
    const p = fn();
    if (p && typeof p.catch === 'function') {
      p.catch(err => console.error('[WhatsApp Notify Error]:', err.message || err));
    }
  } catch (err) {
    console.error('[WhatsApp Notify Error]:', err.message || err);
  }
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({
  limit: '100mb',
  // Raw body kept for the Meta webhook signature check (X-Hub-Signature-256)
  verify: (req, _res, buf) => { if (req.originalUrl && req.originalUrl.startsWith('/api/whatsapp/webhook')) req.rawBody = buf; }
}));

function featureDisabled(res, key) {
  return res.status(403).json({ code: 'FEATURE_DISABLED', feature: key, error: 'This feature is switched off (Settings -> App Sections).' });
}
function requireFeature(key) {
  return (req, res, next) => (db.getFeatures()[key] ? next() : featureDisabled(res, key));
}
app.use(express.urlencoded({ extended: true, limit: '100mb' }));

// Prevent stale mobile/desktop browser caching of API data across devices
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

app.use('/fonts/noto-arabic', express.static(
  path.join(path.dirname(require.resolve('@fontsource/noto-sans-arabic/package.json')), 'files'),
  {
    maxAge: '365d',
    immutable: true,
    setHeaders: (res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
  }
));

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
    } else if (filePath.toLowerCase().endsWith('.ttf')) {
      res.setHeader('Content-Type', 'font/ttf');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
  }
}));

function auditAdminAction(req, { actionType, entityType, entityId, previousValues = null, updatedValues = null, metadata = {} }) {
  try {
    const ua = String(req.headers['user-agent'] || '');
    const isMobileUa = /mobile|android|iphone|ipad|ipod/i.test(ua);
    db.recordAdminAudit({
      adminId: req.user ? req.user.id : 'unknown',
      adminName: req.user ? req.user.name : 'Admin',
      adminUsername: req.user ? req.user.username : '',
      actionType,
      entityType,
      entityId,
      previousValues,
      updatedValues,
      metadata: {
        deviceType: isMobileUa ? 'mobile' : 'desktop',
        userAgent: ua.slice(0, 200),
        ...metadata
      }
    });
  } catch (err) {
    console.warn('[Admin Audit Hook]:', err.message);
  }
}

// Isolated Sandbox Integration API (uses separate data/sandbox/ordercenter_sandbox.db only; never touches production db.js or WhatsApp)
app.use('/api/integration/sandbox', createSandboxIntegrationRouter());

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
      phone: user.phone || '',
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
  const { name, username, phone, password, role, partner } = req.body;

  if (!name || !password) {
    return res.status(400).json({ error: 'Full name and password are required.' });
  }

  const formattedPhone = db.formatPhoneNumber(phone);
  if (!formattedPhone) {
    return res.status(400).json({ error: 'Phone number is required.' });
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
    phone: formattedPhone,
    password: password.trim(),
    role: assignedRole,
    partner: partner || 'Staff'
  });

  res.status(201).json({
    message: `User ${newUser.name} created successfully as ${assignedRole.toUpperCase()}.`,
    user: newUser
  });
});

// Update User Phone Number (applies to both Users and Admins)
app.put('/api/users/:id/phone', authMiddleware, adminMiddleware, (req, res) => {
  const { phone } = req.body || {};
  const user = db.getUserById(req.params.id);

  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }

  const formattedPhone = db.formatPhoneNumber(phone);
  if (!formattedPhone) {
    return res.status(400).json({ error: 'Please enter a valid phone number.' });
  }

  db.updateUserPhone(user.id, formattedPhone);
  auditAdminAction(req, {
    actionType: 'edit_phone',
    entityType: 'user',
    entityId: user.id,
    previousValues: { id: user.id, username: user.username, name: user.name, phone: user.phone || '' },
    updatedValues: { id: user.id, username: user.username, name: user.name, phone: formattedPhone }
  });
  res.json({
    message: `Phone number for ${user.name} updated successfully.`,
    phone: formattedPhone,
    user: { ...user, phone: formattedPhone }
  });
});

// Toggle User Status
app.patch('/api/users/:id/status', authMiddleware, adminMiddleware, (req, res) => {
  const { id } = req.params;
  const { active } = req.body;

  if (id === req.user.id) {
    return res.status(400).json({ error: 'You cannot deactivate your own administrative account.' });
  }

  const prevUser = db.getUserById(id);
  db.updateUserStatus(id, active);
  auditAdminAction(req, {
    actionType: 'edit_status',
    entityType: 'user',
    entityId: id,
    previousValues: prevUser ? { id: prevUser.id, username: prevUser.username, name: prevUser.name, active: Boolean(prevUser.active) } : null,
    updatedValues: { id, active: Boolean(active) }
  });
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
  auditAdminAction(req, {
    actionType: 'reset_password',
    entityType: 'user',
    entityId: user.id,
    previousValues: { id: user.id, username: user.username, name: user.name },
    updatedValues: { id: user.id, passwordReset: true }
  });
  res.json({ message: `Password for @${user.username} updated successfully.` });
});

// Delete User
app.delete('/api/users/:id', authMiddleware, adminMiddleware, (req, res) => {
  const { id } = req.params;

  if (id === req.user.id) {
    return res.status(400).json({ error: 'You cannot delete your own account while signed in.' });
  }

  const prevUser = db.getUserById(id);
  db.deleteUser(id);
  auditAdminAction(req, {
    actionType: 'delete',
    entityType: 'user',
    entityId: id,
    previousValues: prevUser ? { id: prevUser.id, username: prevUser.username, name: prevUser.name, phone: prevUser.phone || '', role: prevUser.role, partner: prevUser.partner, active: Boolean(prevUser.active) } : null,
    updatedValues: { deleted: true }
  });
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
  if (err && err.code === 'INSUFFICIENT_BALANCE') {
    body.accountId = err.accountId;
    body.accountName = err.accountName;
    body.availableBalance = err.availableBalance;
    body.requestedAmount = err.requestedAmount;
    body.shortfall = err.shortfall;
    body.originalAmount = err.originalAmount;
    body.currency = err.currency;
    body.exchangeRate = err.exchangeRate;
  }
  if (status >= 500) console.error('[Ledger Error]:', err);
  res.status(status).json(body);
}

// Create Transaction (Admin only: the UI only lets admins record money movements)
app.post('/api/transactions', authMiddleware, adminMiddleware, (req, res) => {
  const tx = req.body || {};
  if (!tx.type || !tx.accountId || tx.amount === undefined || tx.amount === null || tx.amount === '') {
    return res.status(400).json({ error: 'Missing required transaction fields.' });
  }
  const idempotencyKey = String(tx.idempotencyKey || req.headers['x-idempotency-key'] || '').trim();
  if (idempotencyKey) {
    const existingAudit = db.findAuditByIdempotencyKey(idempotencyKey);
    if (existingAudit && existingAudit.tx_id) {
      const existingTx = readTxSnapshot(existingAudit.tx_id);
      if (existingTx) {
        return res.status(200).json({ message: 'Transaction already recorded.', transaction: existingTx, duplicate: true });
      }
    }
  }
  try {
    const beforeBalances = db.allAccountBalances();
    const created = db.createTransaction(tx, req.user.name);
    const afterBalances = db.allAccountBalances();
    db.recordConfirmationAudit({
      actionType: created.type,
      entityId: created.id,
      txId: created.id,
      referenceNumber: created.refNumber || created.id,
      confirmedAccountId: created.accountId,
      confirmedToAccountId: created.toAccountId || null,
      previousFormAccountId: tx.previousFormAccountId || null,
      previousFormToAccountId: tx.previousFormToAccountId || null,
      amount: created.amount,
      currency: created.currency,
      exchangeRate: created.exchangeRate,
      amountIQD: created.amountIQD,
      balanceBefore: beforeBalances[created.accountId],
      balanceAfter: afterBalances[created.accountId],
      toBalanceBefore: created.toAccountId ? beforeBalances[created.toAccountId] : undefined,
      toBalanceAfter: created.toAccountId ? afterBalances[created.toAccountId] : undefined,
      partner: created.partner || '',
      notes: created.notes || '',
      confirmedBy: req.user.name,
      idempotencyKey: idempotencyKey || null
    });
    fireWhatsApp(() => wa.notifyTransactionCreated({
      tx: created,
      beforeBalances,
      afterBalances,
      performedBy: req.user.name,
      requestKey: idempotencyKey || undefined
    }));
    res.status(201).json({ message: 'Transaction logged.', transaction: created });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to create transaction.');
  }
});

// Update Transaction (Admin only; amountIQD always recomputed on the server)
app.put('/api/transactions/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const oldTx = readTxSnapshot(req.params.id);
    const beforeBalances = db.allAccountBalances();
    const updated = db.updateTransaction(req.params.id, req.body || {});
    const afterBalances = db.allAccountBalances();
    auditAdminAction(req, {
      actionType: 'edit',
      entityType: 'transaction',
      entityId: req.params.id,
      previousValues: oldTx,
      updatedValues: updated,
      metadata: { beforeBalances, afterBalances }
    });
    fireWhatsApp(() => wa.notifyTransactionUpdated({
      oldTx,
      newTx: updated,
      beforeBalances,
      afterBalances,
      performedBy: req.user.name,
      requestKey: req.headers['x-idempotency-key']
    }));
    res.json({ message: 'Transaction updated.', transaction: updated });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to update transaction.');
  }
});

// Delete Transaction (Admin only; loan/repayment transactions must be removed via the loan)
app.delete('/api/transactions/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const oldTx = readTxSnapshot(req.params.id);
    const beforeBalances = db.allAccountBalances();
    db.deleteTransaction(req.params.id);
    const afterBalances = db.allAccountBalances();
    auditAdminAction(req, {
      actionType: 'delete',
      entityType: 'transaction',
      entityId: req.params.id,
      previousValues: oldTx,
      updatedValues: { deleted: true },
      metadata: { beforeBalances, afterBalances, reversibleSnapshot: true }
    });
    fireWhatsApp(() => wa.notifyTransactionDeleted({
      oldTx,
      beforeBalances,
      afterBalances,
      performedBy: req.user.name,
      requestKey: req.headers['x-idempotency-key']
    }));
    res.json({ message: 'Transaction removed.' });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to delete transaction.');
  }
});

// Clear All Transactions (Admin Only)
app.post('/api/transactions/clear-all', authMiddleware, adminMiddleware, (req, res) => {
  const snapshot = guardBulkDelete(req, res, 'preclear_transactions');
  if (!snapshot) return;
  const beforeBalances = db.allAccountBalances();
  db.clearAllTransactions();
  const afterBalances = db.allAccountBalances();
  fireWhatsApp(() => wa.notifyOtherFinancialChange({
    eventType: 'bulk_clear_transactions',
    refId: path.basename(snapshot),
    previousBalance: sumBalances(beforeBalances),
    newBalance: sumBalances(afterBalances),
    currency: 'IQD',
    changeReason: 'All Transaction Records Cleared',
    notes: `Safety snapshot: ${path.basename(snapshot)}`,
    performedBy: req.user.name,
    requestKey: req.headers['x-idempotency-key']
  }));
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

// Canonical partner financial summary (Income Brought, Active Loan, Net Due)
app.get('/api/partners/summary', authMiddleware, (req, res) => {
  res.json({ partners: db.getPartnerAccounting() });
});

// ==========================================
// ACCOUNT RUNNING BALANCE & PDF STATEMENT ROUTES
// ==========================================

// Authoritative per-account statement with chronological running balances & date-range opening/closing (default: Newest First)
app.get('/api/accounts/:accountId/statement', authMiddleware, (req, res) => {
  try {
    const { from, to, sort } = req.query || {};
    const statement = buildAccountStatement(db, req.params.accountId, {
      fromDate: from || '',
      toDate: to || '',
      sort: sort === 'asc' ? 'asc' : 'desc'
    });
    res.json({ statement });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || 'Failed to build account statement.' });
  }
});

// Professional A4 Vector PDF account statement (uses the exact same calculation engine & selected display order)
app.get('/api/accounts/:accountId/statement/pdf', authMiddleware, requireFeature('feature_pdf_statements'), async (req, res) => {
  try {
    const { from, to, sort } = req.query || {};
    const statement = buildAccountStatement(db, req.params.accountId, {
      fromDate: from || '',
      toDate: to || '',
      sort: sort === 'asc' ? 'asc' : 'desc'
    });
    const pdfBuffer = await renderStatementPdf(statement, { generatedBy: req.user.name });
    const safeAcc = String(statement.account.id).toUpperCase();
    const fromPart = statement.period.fromDate || 'ALL';
    const toPart = statement.period.toDate || statement.period.displayTo;
    const filename = `OrderCenter_Statement_${safeAcc}_${fromPart}_to_${toPart}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[PDF Statement Error]:', err);
    const status = err && err.status ? err.status : 500;
    const safeMsg = (status < 500 || err.code === 'PDF_ENGINE_UNAVAILABLE')
      ? (err.message || 'Failed to generate PDF account statement.')
      : 'Unable to generate PDF statement right now. Please try again.';
    res.status(status).json({ error: safeMsg });
  }
});

// Authoritative operating analytics & category breakdown (single source of truth matching Analytics PDF)
app.get('/api/analytics', authMiddleware, (req, res) => {
  try {
    const { from, to } = req.query || {};
    const analytics = db.getOperatingAnalytics({
      fromDate: from || '',
      toDate: to || ''
    });
    res.json({ analytics });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || 'Failed to compute analytics.' });
  }
});

// Server-side A4 Vector PDF: Partners, Equity & Loans Register
app.get('/api/reports/partners/pdf', authMiddleware, requireFeature('feature_pdf_statements'), async (req, res) => {
  try {
    const { from, to } = req.query || {};
    const sort = req.query && req.query.sort === 'asc' ? 'asc' : 'desc';
    const pdfBuffer = await renderPartnersReportPdf(db, {
      generatedBy: req.user.name,
      sort,
      fromDate: from || '',
      toDate: to || ''
    });
    const today = new Date().toISOString().slice(0, 10);
    const rangeTag = (from || to) ? `_${from || 'ALL'}_to_${to || today}` : `_${today}`;
    const filename = `OrderCenter_Partners_Loans_Report${rangeTag}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[PDF Partners Report Error]:', err);
    const status = err && err.status ? err.status : 500;
    res.status(status).json({ error: status < 500 || err.code === 'PDF_ENGINE_UNAVAILABLE' ? err.message : 'Unable to generate Partners & Loans PDF report.' });
  }
});

// Server-side A4 Vector PDF: Financial Analytics (Income & Expense Report)
app.get('/api/reports/analytics/pdf', authMiddleware, requireFeature('feature_pdf_statements'), async (req, res) => {
  try {
    const { from, to } = req.query || {};
    const pdfBuffer = await renderAnalyticsReportPdf(db, {
      generatedBy: req.user.name,
      fromDate: from || '',
      toDate: to || ''
    });
    const today = new Date().toISOString().slice(0, 10);
    const rangeTag = (from || to) ? `_${from || 'ALL'}_to_${to || today}` : `_${today}`;
    const filename = `OrderCenter_Financial_Analytics${rangeTag}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdfBuffer);
  } catch (err) {
    console.error('[PDF Analytics Report Error]:', err);
    const status = err && err.status ? err.status : 500;
    res.status(status).json({ error: status < 500 || err.code === 'PDF_ENGINE_UNAVAILABLE' ? err.message : 'Unable to generate Financial Analytics PDF report.' });
  }
});

// Update Opening Balances (Admin Only)
app.put('/api/balances', authMiddleware, adminMiddleware, (req, res) => {
  const balances = req.body;
  const oldOpening = db.getOpeningBalances();
  const beforeBalances = db.allAccountBalances();
  db.setOpeningBalances(balances);
  const newOpening = db.getOpeningBalances();
  const afterBalances = db.allAccountBalances();
  auditAdminAction(req, {
    actionType: 'edit',
    entityType: 'opening_balances',
    entityId: 'opening_balances',
    previousValues: oldOpening,
    updatedValues: newOpening,
    metadata: { beforeBalances, afterBalances }
  });
  fireWhatsApp(() => wa.notifyOpeningBalancesChanged({
    oldOpening,
    newOpening,
    beforeBalances,
    afterBalances,
    notes: balances && balances.notes ? balances.notes : '',
    performedBy: req.user.name,
    requestKey: req.headers['x-idempotency-key']
  }));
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
  const oldRate = db.getExchangeRate();
  const updated = db.setExchangeRate(rate);
  if (Number(oldRate) !== Number(updated)) {
    fireWhatsApp(() => wa.notifyOtherFinancialChange({
      eventType: 'exchange_rate_changed',
      refId: 'EXCHANGE_RATE',
      accountName: 'USD / IQD Exchange Rate',
      previousBalance: oldRate,
      newBalance: updated,
      currency: 'IQD',
      changeReason: `USD Exchange Rate Updated (1 USD = ${updated} IQD)`,
      notes: req.body.notes || '',
      performedBy: req.user.name,
      requestKey: req.headers['x-idempotency-key']
    }));
  }
  res.json({ message: 'Exchange rate updated successfully across entire system.', exchangeRate: updated });
});

app.post('/api/settings/exchange-rate', authMiddleware, adminMiddleware, (req, res) => {
  const rate = Number(req.body.exchangeRate) || Number(req.body.rate);
  if (!rate || rate <= 0) {
    return res.status(400).json({ error: 'Valid positive exchange rate is required.' });
  }
  const oldRate = db.getExchangeRate();
  const updated = db.setExchangeRate(rate);
  if (Number(oldRate) !== Number(updated)) {
    fireWhatsApp(() => wa.notifyOtherFinancialChange({
      eventType: 'exchange_rate_changed',
      refId: 'EXCHANGE_RATE',
      accountName: 'USD / IQD Exchange Rate',
      previousBalance: oldRate,
      newBalance: updated,
      currency: 'IQD',
      changeReason: `USD Exchange Rate Updated (1 USD = ${updated} IQD)`,
      notes: req.body.notes || '',
      performedBy: req.user.name,
      requestKey: req.headers['x-idempotency-key']
    }));
  }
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

  const idempotencyKey = String(loan.idempotencyKey || req.headers['x-idempotency-key'] || '').trim();
  if (idempotencyKey) {
    const existingAudit = db.findAuditByIdempotencyKey(idempotencyKey);
    if (existingAudit && existingAudit.entity_id) {
      const existingLoan = readLoanSnapshot(existingAudit.entity_id);
      const existingTx = existingAudit.tx_id ? readTxSnapshot(existingAudit.tx_id) : null;
      if (existingLoan) {
        return res.status(200).json({ message: 'Loan record already logged.', loan: existingLoan, transaction: existingTx, duplicate: true });
      }
    }
  }

  try {
    const beforeBalances = db.allAccountBalances();
    if (loan.withTransaction) {
      const result = db.createLoanWithTransaction(loan, req.user.name);
      const afterBalances = db.allAccountBalances();
      const partnerSummary = db.getPartnerAccounting();
      db.recordConfirmationAudit({
        actionType: result.loan.direction === 'given' ? 'loan_given' : 'loan_borrowed',
        entityId: result.loan.id,
        txId: result.transaction ? result.transaction.id : null,
        referenceNumber: (result.transaction && result.transaction.refNumber) || result.loan.id,
        confirmedAccountId: result.loan.accountId,
        previousFormAccountId: loan.previousFormAccountId || null,
        amount: result.loan.amount,
        currency: result.loan.currency,
        exchangeRate: result.loan.exchangeRate,
        amountIQD: result.transaction ? result.transaction.amountIQD : db.computeAmountIQD(result.loan.amount, result.loan.currency, result.loan.exchangeRate),
        balanceBefore: beforeBalances[result.loan.accountId],
        balanceAfter: afterBalances[result.loan.accountId],
        partner: result.loan.personName || result.loan.partner || '',
        notes: result.loan.notes || '',
        confirmedBy: req.user.name,
        idempotencyKey: idempotencyKey || null
      });
      fireWhatsApp(() => wa.notifyLoanEvent({
        action: 'created',
        loan: result.loan,
        beforeBalances,
        afterBalances,
        partnerSummary,
        performedBy: req.user.name,
        requestKey: idempotencyKey || undefined
      }));
      return res.status(201).json({ message: 'Loan record logged.', loan: result.loan, transaction: result.transaction });
    }
    // Legacy path (loan record only). Atomic balance rule enforced inside db.createLoan.
    if (loan.direction === 'given') {
      const accountId = loan.accountId || 'fib';
      if (!db.VALID_ACCOUNTS.includes(accountId)) return res.status(400).json({ error: 'Invalid account specified.' });
    }
    if (!(Number(loan.amount) > 0)) return res.status(400).json({ error: 'Amount must be a number greater than 0.' });
    const created = db.createLoan(loan);
    const afterBalances = db.allAccountBalances();
    const partnerSummary = db.getPartnerAccounting();
    db.recordConfirmationAudit({
      actionType: created.direction === 'given' ? 'loan_given' : 'loan_borrowed',
      entityId: created.id,
      txId: created.txId || null,
      referenceNumber: created.id,
      confirmedAccountId: created.accountId,
      previousFormAccountId: loan.previousFormAccountId || null,
      amount: created.amount,
      currency: created.currency,
      exchangeRate: created.exchangeRate,
      amountIQD: db.computeAmountIQD(created.amount, created.currency, created.exchangeRate),
      balanceBefore: beforeBalances[created.accountId],
      balanceAfter: afterBalances[created.accountId],
      partner: created.personName || created.partner || '',
      notes: created.notes || '',
      confirmedBy: req.user.name,
      idempotencyKey: idempotencyKey || null
    });
    fireWhatsApp(() => wa.notifyLoanEvent({
      action: 'created',
      loan: created,
      beforeBalances,
      afterBalances,
      partnerSummary,
      performedBy: req.user.name,
      requestKey: idempotencyKey || undefined
    }));
    res.status(201).json({ message: 'Loan record logged.', loan: created });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to create loan.');
  }
});

// Update Loan (Admin only). Linked transaction is updated in the same SQLite transaction.
app.put('/api/loans/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const oldLoan = readLoanSnapshot(req.params.id);
    const beforeBalances = db.allAccountBalances();
    const result = db.updateLoan(req.params.id, req.body || {});
    const afterBalances = db.allAccountBalances();
    auditAdminAction(req, {
      actionType: 'edit',
      entityType: 'loan',
      entityId: req.params.id,
      previousValues: oldLoan,
      updatedValues: result.loan,
      metadata: { beforeBalances, afterBalances, linkedTxId: result.transaction ? result.transaction.id : null }
    });
    fireWhatsApp(() => wa.notifyLoanEvent({
      action: 'updated',
      loan: result.loan,
      oldLoan,
      beforeBalances,
      afterBalances,
      performedBy: req.user.name,
      requestKey: req.headers['x-idempotency-key']
    }));
    res.json({ message: 'Loan record updated.', loan: result.loan, transaction: result.transaction });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to update loan.');
  }
});

// Delete Loan (Admin only). Removes its transaction, repayments and their transactions atomically.
app.delete('/api/loans/:id', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const oldLoan = readLoanSnapshot(req.params.id);
    const oldRepayments = db.db.prepare('SELECT * FROM loan_repayments WHERE loan_id = ?').all(req.params.id);
    const beforeBalances = db.allAccountBalances();
    const result = db.deleteLoan(req.params.id);
    const afterBalances = db.allAccountBalances();
    auditAdminAction(req, {
      actionType: 'delete',
      entityType: 'loan',
      entityId: req.params.id,
      previousValues: { loan: oldLoan, repayments: oldRepayments },
      updatedValues: { deleted: true, removedTxIds: result.removedTxIds || [] },
      metadata: { beforeBalances, afterBalances, reversibleSnapshot: true }
    });
    fireWhatsApp(() => wa.notifyLoanEvent({
      action: 'deleted',
      loan: oldLoan,
      beforeBalances,
      afterBalances,
      performedBy: req.user.name,
      requestKey: req.headers['x-idempotency-key']
    }));
    res.json({ message: 'Loan record removed.', ...result });
  } catch (err) {
    sendLedgerError(res, err, 'Failed to delete loan.');
  }
});

// Clear All Loans (Admin Only)
app.post('/api/loans/clear-all', authMiddleware, adminMiddleware, (req, res) => {
  const snapshot = guardBulkDelete(req, res, 'preclear_loans');
  if (!snapshot) return;
  const beforeBalances = db.allAccountBalances();
  db.clearAllLoans();
  const afterBalances = db.allAccountBalances();
  fireWhatsApp(() => wa.notifyOtherFinancialChange({
    eventType: 'bulk_clear_loans',
    refId: path.basename(snapshot),
    previousBalance: sumBalances(beforeBalances),
    newBalance: sumBalances(afterBalances),
    currency: 'IQD',
    changeReason: 'All Loan Records Cleared',
    notes: `Safety snapshot: ${path.basename(snapshot)}`,
    performedBy: req.user.name,
    requestKey: req.headers['x-idempotency-key']
  }));
  res.json({ message: 'All loan records cleared.', snapshot: path.basename(snapshot) });
});

// Audit Trail for Confirmed Financial Transactions (Admin Only)
app.get('/api/audit/confirmations', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const limit = Number(req.query.limit) || 100;
    res.json({ logs: db.getConfirmationAuditLogs(limit) });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to fetch confirmation audit history.' });
  }
});

// Audit Trail for Super Admin Edits & Deletions across all devices (Admin Only)
app.get('/api/audit/admin', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const { entityType = '', actionType = '', limit = 100 } = req.query || {};
    res.json({ logs: db.getAdminAuditLogs({ entityType, actionType, limit }) });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to fetch admin audit log.' });
  }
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
    const oldLoan = readLoanSnapshot(rep.loanId);
    const beforeBalances = db.allAccountBalances();
    const idempotencyKey = rep.idempotencyKey || req.headers['x-idempotency-key'] || '';
    const result = db.createLoanRepayment({ ...rep, idempotencyKey }, req.user.name);
    if (result.duplicate) {
      return res.status(200).json({ message: 'Repayment already recorded.', ...result });
    }
    const afterBalances = db.allAccountBalances();
    const partnerSummary = db.getPartnerAccounting();
    db.recordConfirmationAudit({
      actionType: 'loan_repayment',
      entityId: result.repayment ? result.repayment.id : rep.loanId,
      txId: result.transaction ? result.transaction.id : null,
      referenceNumber: (result.transaction && result.transaction.refNumber) || rep.refNumber || rep.loanId,
      confirmedAccountId: rep.accountId,
      previousFormAccountId: rep.previousFormAccountId || null,
      amount: result.repayment ? result.repayment.amount : rep.amount,
      currency: result.repayment ? result.repayment.currency : (oldLoan ? oldLoan.currency : 'IQD'),
      exchangeRate: result.repayment ? result.repayment.exchangeRate : (oldLoan ? oldLoan.exchangeRate : null),
      amountIQD: result.transaction ? result.transaction.amountIQD : (result.repayment ? result.repayment.amountIQD : 0),
      balanceBefore: beforeBalances[rep.accountId],
      balanceAfter: afterBalances[rep.accountId],
      partner: (result.loan && (result.loan.personName || result.loan.partner)) || '',
      notes: (result.repayment && result.repayment.notes) || rep.notes || '',
      confirmedBy: req.user.name,
      idempotencyKey: idempotencyKey || null
    });
    fireWhatsApp(() => wa.notifyLoanEvent({
      action: 'repaid',
      loan: result.loan,
      repayment: result.repayment,
      oldLoan,
      beforeBalances,
      afterBalances,
      partnerSummary,
      performedBy: req.user.name,
      requestKey: idempotencyKey || undefined
    }));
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
    const oldRep = readRepSnapshot(req.params.id);
    const beforeBalances = db.allAccountBalances();
    const result = db.deleteLoanRepayment(req.params.id);
    const afterBalances = db.allAccountBalances();
    auditAdminAction(req, {
      actionType: 'delete',
      entityType: 'loan_repayment',
      entityId: req.params.id,
      previousValues: oldRep,
      updatedValues: { deleted: true, restoredLoan: result.loan || null, removedTxId: result.removedTxId || null },
      metadata: { beforeBalances, afterBalances, reversibleSnapshot: true }
    });
    if (result.loan && oldRep) {
      fireWhatsApp(() => wa.notifyLoanEvent({
        action: 'repayment_deleted',
        loan: result.loan,
        repayment: oldRep,
        beforeBalances,
        afterBalances,
        performedBy: req.user.name,
        requestKey: req.headers['x-idempotency-key']
      }));
    }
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
    const beforeBalances = db.allAccountBalances();
    db.resetEverything();
    const afterBalances = db.allAccountBalances();
    fireWhatsApp(() => wa.notifyOtherFinancialChange({
      eventType: 'system_reset',
      refId: path.basename(snapshot),
      previousBalance: sumBalances(beforeBalances),
      newBalance: sumBalances(afterBalances),
      currency: 'IQD',
      changeReason: 'Full System Reset to Zero',
      notes: `Safety snapshot: ${path.basename(snapshot)}`,
      performedBy: req.user.name,
      requestKey: req.headers['x-idempotency-key']
    }));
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

    const beforeBalances = db.allAccountBalances();
    db.restoreBackup(backupData, { allowEmpty: req.body.allowEmpty === true || backupData.allowEmpty === true });
    const afterBalances = db.allAccountBalances();
    fireWhatsApp(() => wa.notifyOtherFinancialChange({
      eventType: 'backup_restored',
      refId: 'BACKUP_RESTORE',
      previousBalance: sumBalances(beforeBalances),
      newBalance: sumBalances(afterBalances),
      currency: 'IQD',
      changeReason: 'Database Restored from Backup',
      notes: backupData.exportedAt ? `Backup exported at: ${backupData.exportedAt}` : '',
      performedBy: req.user.name,
      requestKey: req.headers['x-idempotency-key']
    }));
    res.json({ message: 'System database restored successfully from backup.' });
  } catch (err) {
    console.error('[API Restore Error]:', err.message);
    const body = { error: 'Failed to restore database: ' + err.message };
    if (err.code) body.code = err.code;
    res.status(err.status || 500).json(body);
  }
});

// ==========================================
// WHATSAPP FINANCIAL NOTIFICATION ROUTES (ADMIN ONLY)
// ==========================================

app.get('/api/health', async (req, res) => {
  let pdfReady = false;
  try {
    const h = await getPdfHealth();
    pdfReady = Boolean(h && h.ready);
  } catch (_) {}
  res.json({ ok: true, uptimeSeconds: Math.round(process.uptime()), pdfReady });
});

app.get('/api/whatsapp/status', authMiddleware, adminMiddleware, (req, res) => {
  const cfg = wa.getPublicConfig();
  res.json({
    provider: cfg.provider,
    connected: cfg.connected,
    connectionStatus: cfg.connectionStatus,
    manualDisconnect: cfg.manualDisconnect,
    reconnectAttempts: cfg.reconnectAttempts,
    qrStatus: cfg.qrStatus,
    qrDataUrl: cfg.qrDataUrl,
    qrUpdatedAt: cfg.qrUpdatedAt,
    pairingCode: cfg.pairingCode,
    hasSavedSession: cfg.hasSavedSession,
    senderPhone: cfg.senderPhone,
    senderPhoneE164: cfg.senderPhoneE164,
    verifiedName: cfg.verifiedName,
    verifiedDisplayPhone: cfg.verifiedDisplayPhone,
    lastVerifiedAt: cfg.lastVerifiedAt,
    lastConnectedAt: cfg.lastConnectedAt,
    lastDisconnectedAt: cfg.lastDisconnectedAt,
    lastHealthCheckAt: cfg.lastHealthCheckAt,
    lastError: cfg.lastError,
    hasAccessToken: cfg.hasAccessToken,
    stats: cfg.stats
  });
});

app.get('/api/whatsapp/config', authMiddleware, adminMiddleware, (req, res) => {
  res.json({
    config: wa.getPublicConfig(),
    categories: wa.ALL_CATEGORIES
  });
});

app.put('/api/whatsapp/config', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const config = wa.updateConfig(req.body || {});
    const msg = config.provider === 'whatsapp_qr'
      ? 'WhatsApp sender saved. Click "Connect via QR Code" to link your WhatsApp phone.'
      : 'WhatsApp sender configuration saved. Click "Test Connection" to verify with Meta Cloud API.';
    res.json({ message: msg, config });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || 'Failed to save WhatsApp configuration.' });
  }
});

app.post('/api/whatsapp/connect-qr', authMiddleware, adminMiddleware, requireFeature('feature_whatsapp_alerts'), async (req, res) => {
  try {
    const { usePairingCode, pairingPhone, resetSession } = req.body || {};
    const cfg = wa.getPublicConfig();
    const phoneForPairing = usePairingCode ? (pairingPhone || cfg.senderPhoneE164 || cfg.senderPhone) : '';
    const result = await wa.startQrConnection({
      usePairingPhone: phoneForPairing,
      resetSession: Boolean(resetSession)
    });
    res.status(result.ok ? 200 : 500).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Failed to start WhatsApp QR session.' });
  }
});

app.post('/api/whatsapp/test-connection', authMiddleware, adminMiddleware, requireFeature('feature_whatsapp_alerts'), async (req, res) => {
  try {
    const result = await wa.testConnection();
    res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, connected: false, error: err.message || 'Failed to test WhatsApp connection.' });
  }
});

app.post('/api/whatsapp/disconnect', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const clearCredentials = Boolean(req.body && req.body.clearCredentials);
    const unlink = Boolean(req.body && req.body.unlink);
    const config = await wa.disconnect({ clearCredentials, unlink });
    const msg = (unlink || clearCredentials)
      ? 'WhatsApp device logged out and stored session credentials removed.'
      : 'WhatsApp paused/disconnected. Saved session preserved — click Reconnect anytime without scanning QR.';
    res.json({ message: msg, config });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to disconnect WhatsApp.' });
  }
});

app.post('/api/whatsapp/queue/process', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const results = await wa.processPendingQueue();
    res.json({ ok: true, processed: results.length, results, config: wa.getPublicConfig() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Failed to process WhatsApp queue.' });
  }
});

app.get('/api/whatsapp/recipients', authMiddleware, adminMiddleware, (req, res) => {
  res.json({
    recipients: wa.getRecipients(),
    categories: wa.ALL_CATEGORIES
  });
});

app.put('/api/whatsapp/recipients/:userId', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const recipient = wa.updateRecipient(req.params.userId, req.body || {});
    res.json({ message: `Notification preferences updated for ${recipient.name}.`, recipient });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || 'Failed to update recipient preferences.' });
  }
});

app.get('/api/whatsapp/notifications', authMiddleware, adminMiddleware, (req, res) => {
  const { status, category, eventType, limit } = req.query || {};
  res.json(wa.getNotificationHistory({ status, category, eventType, limit }));
});

app.post('/api/whatsapp/notifications/:id/retry', authMiddleware, adminMiddleware, requireFeature('feature_whatsapp_alerts'), async (req, res) => {
  try {
    const result = await wa.retryNotification(req.params.id);
    res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, error: err.message || 'Failed to retry notification.' });
  }
});

// Meta Cloud API Delivery Status Webhook (upgrades 'sent' -> 'delivered' only upon provider confirmation)
app.get('/api/whatsapp/webhook', (req, res) => {
  const verifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '';
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (verifyToken && mode === 'subscribe' && token === verifyToken) {
    return res.status(200).send(challenge);
  }
  return res.status(403).json({ error: 'Webhook verification failed.' });
});

app.post('/api/whatsapp/webhook', (req, res) => {
  // Only Meta may post here: the X-Hub-Signature-256 HMAC (app secret) must match. Without a configured
  // WHATSAPP_APP_SECRET every POST is refused.
  const appSecret = process.env.WHATSAPP_APP_SECRET || '';
  const sig = String(req.get('X-Hub-Signature-256') || '');
  if (!appSecret || !req.rawBody || !sig.startsWith('sha256=')) return res.status(403).json({ error: 'Invalid webhook signature.' });
  const expected = 'sha256=' + require('crypto').createHmac('sha256', appSecret).update(req.rawBody).digest('hex');
  const a = Buffer.from(expected); const b = Buffer.from(sig);
  if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) return res.status(403).json({ error: 'Invalid webhook signature.' });
  try {
    wa.processWebhookStatus(req.body || {});
  } catch (err) {
    console.warn('[WhatsApp Webhook]:', err.message);
  }
  res.status(200).json({ received: true });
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
const server = app.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`Order Center ERP Server is running on port ${PORT}`);
  console.log(`Web Portal URL: http://localhost:${PORT}`);
  console.log(`Administrator: Wazham (username: admin)`);
  console.log(`SQLite Database: ${path.join(__dirname, 'data', 'ordercenter.db')}`);
  console.log(`====================================================`);
});

// Graceful shutdown: cleanly close WhatsApp WebSocket WITHOUT logging out or wiping encrypted credentials
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] Received ${signal} — shutting down gracefully (preserving WhatsApp session)...`);
  try { wa.shutdown(); } catch (_) {}
  try { await closePdfBrowser(); } catch (_) {}
  try {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  } catch (_) {
    process.exit(0);
  }
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
