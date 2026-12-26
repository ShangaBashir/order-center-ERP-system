/**
 * Order Center ERP — DEDICATED ISOLATED SANDBOX SERVER
 *
 * Runs as a completely separate local Node process (default port: 3001) that:
 * - Loads ONLY sandboxDb.js + sandboxIntegration.js
 * - NEVER opens production data/ordercenter.db
 * - NEVER loads whatsapp.js
 * - Hard-locks all endpoints to TEST / SANDBOX mode with backend-only API key auth
 */
const express = require('express');
const cors = require('cors');
const { createSandboxIntegrationRouter } = require('./sandboxIntegration');
const sandboxDb = require('./sandboxDb');

const app = express();
const PORT = Number(process.env.ERP_SANDBOX_PORT || 3001);

app.use(cors());
app.use(express.json({ limit: '5mb' }));

// Mount ONLY the isolated sandbox integration endpoints
app.use('/api/integration/sandbox', createSandboxIntegrationRouter());

// Explicitly block any production ledger path on this sandbox server
app.all('/api/transactions*', (_req, res) => {
  res.status(403).json({
    ok: false,
    code: 'PRODUCTION_POSTING_DISABLED',
    error: 'This is the isolated ERP Sandbox server. Production ledger endpoints are disabled.',
  });
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'Order Center ERP Sandbox Server',
    mode: 'TEST_SANDBOX',
    productionPostingEnabled: false,
    port: PORT,
    sandboxDbPath: sandboxDb.SANDBOX_DB_PATH,
  });
});

app.listen(PORT, '127.0.0.1', () => {
  console.log('====================================================');
  console.log(`Order Center ERP SANDBOX Server running on http://127.0.0.1:${PORT}`);
  console.log('Mode: TEST / SANDBOX (Production Posting DISABLED)');
  console.log(`Sandbox SQLite DB: ${sandboxDb.SANDBOX_DB_PATH}`);
  console.log('Real WhatsApp: DISABLED (Preview-only)');
  console.log('====================================================');
});
