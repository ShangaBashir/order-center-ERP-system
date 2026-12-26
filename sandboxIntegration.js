/**
 * Order Center ERP — ISOLATED SANDBOX INTEGRATION ROUTER
 *
 * STRICT PRODUCTION SAFEGUARDS:
 * - Uses ONLY sandboxDb.js (data/sandbox/ordercenter_sandbox.db).
 * - Requires backend-only test API key (X-ERP-Sandbox-Key).
 * - Hard-locked to TEST / SANDBOX mode; explicitly rejects any production posting request.
 * - Never triggers real WhatsApp messages or touches production tables.
 */
const express = require('express');
const crypto = require('crypto');
const sandboxDb = require('./sandboxDb');

// Dedicated test-only API credential (overridable via ERP_SANDBOX_API_KEY env var)
const DEFAULT_TEST_SANDBOX_KEY = 'oc_sandbox_test_key_2026_local_only';

function getExpectedSandboxKey() {
  return String(process.env.ERP_SANDBOX_API_KEY || DEFAULT_TEST_SANDBOX_KEY).trim();
}

function timingSafeEquals(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sandboxAuthMiddleware(req, res, next) {
  const providedKey = String(req.headers['x-erp-sandbox-key'] || '').trim();
  const expectedKey = getExpectedSandboxKey();
  if (!timingSafeEquals(providedKey, expectedKey)) {
    return res.status(401).json({
      ok: false,
      code: 'SANDBOX_UNAUTHORIZED',
      error: 'Valid backend-only X-ERP-Sandbox-Key credential is required for ERP sandbox integration.',
    });
  }

  // Technical safeguard: reject any attempt to request production mode
  const requestedMode = String(
    req.headers['x-integration-mode'] || (req.body && req.body.mode) || 'TEST_SANDBOX'
  )
    .trim()
    .toUpperCase();
  if (requestedMode !== 'TEST_SANDBOX' && requestedMode !== 'SANDBOX' && requestedMode !== 'TEST') {
    return res.status(403).json({
      ok: false,
      code: 'PRODUCTION_POSTING_DISABLED',
      error: 'Production financial posting is disabled. Only TEST / SANDBOX mode is authorized.',
    });
  }

  next();
}

function createSandboxIntegrationRouter() {
  const router = express.Router();

  router.use(sandboxAuthMiddleware);

  // Health & mode verification
  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'Order Center ERP — Sandbox Integration API',
      mode: 'TEST_SANDBOX',
      productionPostingEnabled: false,
      realWhatsAppEnabled: false,
      sandboxDbPath: sandboxDb.SANDBOX_DB_PATH,
      accountsCount: sandboxDb.SANDBOX_ACCOUNTS.length,
      timestamp: new Date().toISOString(),
    });
  });

  // Available ERP sandbox treasury accounts & balances
  router.get('/accounts', (_req, res) => {
    res.json({
      ok: true,
      mode: 'TEST_SANDBOX',
      productionPostingEnabled: false,
      accounts: sandboxDb.getAllSandboxAccountsWithBalances(),
      balances: sandboxDb.getAllSandboxBalancesMap(),
    });
  });

  // Sandbox ledger transactions, audit log, and TEST notification previews
  router.get('/transactions', (_req, res) => {
    res.json({
      ok: true,
      mode: 'TEST_SANDBOX',
      productionPostingEnabled: false,
      transactions: sandboxDb.getAllSandboxTransactions(),
      notificationPreviews: sandboxDb.getAllSandboxNotificationPreviews(),
      auditLogs: sandboxDb.getAllSandboxAuditLogs(),
      accounts: sandboxDb.getAllSandboxAccountsWithBalances(),
      balances: sandboxDb.getAllSandboxBalancesMap(),
    });
  });

  // Post a sandbox payment or refund into the isolated sandbox ledger
  router.post('/sync-transaction', (req, res) => {
    try {
      const result = sandboxDb.syncSandboxTransaction(req.body || {});
      return res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      const status = err && err.status ? err.status : 400;
      const body = {
        ok: false,
        syncStatus: 'Failed (Test)',
        code: (err && err.code) || 'SANDBOX_SYNC_ERROR',
        error: (err && err.message) || 'Sandbox transaction rejected.',
        balances: sandboxDb.getAllSandboxBalancesMap(),
        accounts: sandboxDb.getAllSandboxAccountsWithBalances(),
      };
      if (err && err.code === 'INSUFFICIENT_BALANCE') {
        body.accountId = err.accountId;
        body.accountName = err.accountName;
        body.availableBalanceIqd = err.availableBalanceIqd;
        body.requestedAmountIqd = err.requestedAmountIqd;
        body.shortfallIqd = err.shortfallIqd;
      }
      return res.status(status).json(body);
    }
  });

  // Set opening balance on a single sandbox account (sandbox testing only)
  router.post('/set-test-balance', (req, res) => {
    try {
      const { accountId, amountIqd } = req.body || {};
      const result = sandboxDb.setSandboxOpeningBalance(accountId, amountIqd);
      return res.json({ ok: true, mode: 'TEST_SANDBOX', ...result });
    } catch (err) {
      return res.status(err.status || 400).json({
        ok: false,
        code: err.code || 'SANDBOX_BALANCE_ERROR',
        error: err.message || 'Could not update sandbox test balance.',
      });
    }
  });

  // Reset entire sandbox ledger (sandbox only; never touches production)
  router.post('/reset', (req, res) => {
    try {
      const initialBalances = (req.body && req.body.initialBalances) || {};
      const result = sandboxDb.resetSandbox(initialBalances);
      return res.json({ ...result, mode: 'TEST_SANDBOX' });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err.message || 'Failed to reset sandbox database.',
      });
    }
  });

  return router;
}

module.exports = {
  createSandboxIntegrationRouter,
  DEFAULT_TEST_SANDBOX_KEY,
};
