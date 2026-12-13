const fs = require('fs');
const path = require('path');

const BUSINESS_TIMEZONE = process.env.ERP_TIMEZONE || 'Asia/Baghdad';

const ACCOUNT_META = {
  fib: { id: 'fib', name: 'FIB (First Iraqi Bank)', shortName: 'FIB', currency: 'IQD' },
  cihan: { id: 'cihan', name: 'Cihan Bank', shortName: 'Cihan', currency: 'IQD' },
  qi: { id: 'qi', name: 'Qi Card', shortName: 'Qi Card', currency: 'IQD' },
  hyperpost: { id: 'hyperpost', name: 'Hyper Post', shortName: 'Hyper Post', currency: 'IQD' },
  cash: { id: 'cash', name: 'Cash Safe (Drawer)', shortName: 'Cash', currency: 'IQD' }
};

const ALL_ACCOUNTS_META = {
  id: 'all',
  name: 'All Accounts (Consolidated)',
  shortName: 'All',
  currency: 'IQD'
};

function escapeHtml(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatIQDAmount(val, { signed = false } = {}) {
  const n = Math.round(Number(val) || 0);
  if (signed) {
    const sign = n > 0 ? '+' : (n < 0 ? '-' : '');
    return `${sign}IQD ${Math.abs(n).toLocaleString('en-US')}`;
  }
  return n < 0 ? `-IQD ${Math.abs(n).toLocaleString('en-US')}` : `IQD ${n.toLocaleString('en-US')}`;
}

function formatNumberOnly(val) {
  const n = Math.round(Number(val) || 0);
  return n < 0 ? `-${Math.abs(n).toLocaleString('en-US')}` : n.toLocaleString('en-US');
}

function formatUsdOnly(val) {
  const n = Math.abs(Number(val) || 0);
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
}

function formatIqdSuffix(val) {
  const n = Math.round(Math.abs(Number(val) || 0));
  return `${n.toLocaleString('en-US')} IQD`;
}

function formatCurrencyValue(val, currency = 'IQD') {
  const n = Number(val) || 0;
  if (currency === 'USD') {
    return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
  }
  return `${Math.round(n).toLocaleString('en-US')} IQD`;
}

// Convert a Date into YYYY-MM-DD and HH:MM in BUSINESS_TIMEZONE
function formatInBusinessTz(dateObj) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: BUSINESS_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).formatToParts(dateObj);
    const get = (t) => (parts.find(p => p.type === t) || {}).value || '00';
    const hour = get('hour') === '24' ? '00' : get('hour');
    return {
      localDate: `${get('year')}-${get('month')}-${get('day')}`,
      localTime: `${hour}:${get('minute')}`,
      localTimeFull: `${hour}:${get('minute')}:${get('second')}`
    };
  } catch (_) {
    const pad = (n) => String(n).padStart(2, '0');
    return {
      localDate: `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}`,
      localTime: `${pad(dateObj.getHours())}:${pad(dateObj.getMinutes())}`,
      localTimeFull: `${pad(dateObj.getHours())}:${pad(dateObj.getMinutes())}:${pad(dateObj.getSeconds())}`
    };
  }
}

// Parse transaction date string into canonical business-timezone date/time and sortable timestamp
function parseMovementTimestamp(rawDate, fallbackCreatedAt) {
  const s = String(rawDate || '').trim();

  // Case 1: Explicit UTC or offset timestamp (e.g. 2026-11-03T10:47:02.427Z or +03:00)
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      const tz = formatInBusinessTz(d);
      return {
        localDate: tz.localDate,
        localTime: tz.localTime,
        displayDateTime: `${tz.localDate} ${tz.localTime}`,
        sortMs: d.getTime()
      };
    }
  }

  // Case 2: Naive local ISO string (e.g. 2026-10-28T19:42 or 2026-10-28 19:42:15)
  const localMatch = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2})(?::(\d{2}))?)?/);
  if (localMatch) {
    const localDate = localMatch[1];
    const hhmm = localMatch[2] || '00:00';
    const ss = localMatch[3] || '00';
    // Business timezone Asia/Baghdad is UTC+03:00 (no DST)
    const d = new Date(`${localDate}T${hhmm}:${ss}+03:00`);
    const sortMs = isNaN(d.getTime()) ? Date.parse(`${localDate}T${hhmm}:${ss}Z`) || 0 : d.getTime();
    return {
      localDate,
      localTime: hhmm,
      displayDateTime: `${localDate} ${hhmm}`,
      sortMs
    };
  }

  // Fallback to createdAt or epoch 0
  const fallback = new Date(fallbackCreatedAt || 0);
  if (!isNaN(fallback.getTime())) {
    const tz = formatInBusinessTz(fallback);
    return {
      localDate: tz.localDate,
      localTime: tz.localTime,
      displayDateTime: `${tz.localDate} ${tz.localTime}`,
      sortMs: fallback.getTime()
    };
  }
  return { localDate: '1970-01-01', localTime: '00:00', displayDateTime: '1970-01-01 00:00', sortMs: 0 };
}

// Exact same IQD conversion logic as db.allAccountBalances() so reconciliation is always 100% exact
function rowAmountIQD(t) {
  const currency = t.currency || 'IQD';
  if (currency !== 'USD') return Number(t.amount) || 0;
  if (t.amount_iqd !== null && t.amount_iqd !== undefined) return Number(t.amount_iqd) || 0;
  return (Number(t.amount) || 0) * (Number(t.exchange_rate) || 1500);
}

function classifyMovementType(tx, accountId, linkedLoan, linkedRep) {
  if (tx.type === 'transfer') {
    if (accountId === 'all') return 'Transfer';
    return tx.account_id === accountId ? 'Transfer Out' : 'Transfer In';
  }
  if (linkedLoan) {
    return linkedLoan.direction === 'given' ? 'Loan Given' : 'Loan Taken';
  }
  if (linkedRep) {
    return tx.type === 'income' ? 'Loan Repayment (In)' : 'Loan Repayment (Out)';
  }
  const cat = String(tx.category || '').toLowerCase();
  if (cat.includes('company loan (given)')) return 'Loan Given';
  if (cat.includes('company loan (taken)')) return 'Loan Taken';
  if (cat.includes('loan repayment')) return tx.type === 'income' ? 'Loan Repayment (In)' : 'Loan Repayment (Out)';
  if (tx.type === 'income') return 'Income';
  if (tx.type === 'expense') return 'Expense';
  if (tx.type === 'withdrawal') return 'Partner Drawing';
  return tx.type || 'Movement';
}

function isValidYmd(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
}

// ==========================================
// AUTHORITATIVE ACCOUNT STATEMENT BUILDER
// ==========================================
function buildAccountStatement(erpDb, accountId, { fromDate = '', toDate = '', sort = 'asc' } = {}) {
  const accId = String(accountId || '').toLowerCase().trim();
  const isAllAccounts = accId === 'all';
  const account = isAllAccounts ? ALL_ACCOUNTS_META : ACCOUNT_META[accId];
  if (!account) {
    const err = new Error(`Invalid treasury account: ${accountId}`);
    err.status = 400;
    throw err;
  }

  const from = String(fromDate || '').trim();
  const to = String(toDate || '').trim();
  if (from && !isValidYmd(from)) {
    const err = new Error('Invalid From Date format. Expected YYYY-MM-DD.');
    err.status = 400;
    throw err;
  }
  if (to && !isValidYmd(to)) {
    const err = new Error('Invalid To Date format. Expected YYYY-MM-DD.');
    err.status = 400;
    throw err;
  }
  if (from && to && from > to) {
    const err = new Error('From Date cannot be later than To Date.');
    err.status = 400;
    throw err;
  }

  const sqlite = erpDb.db;
  let originalOpeningBalance = 0;
  if (isAllAccounts) {
    sqlite.prepare('SELECT amount FROM opening_balances').all().forEach(r => {
      originalOpeningBalance += Number(r.amount) || 0;
    });
  } else {
    const obRow = sqlite.prepare('SELECT amount FROM opening_balances WHERE account_id = ?').get(accId);
    originalOpeningBalance = obRow ? (Number(obRow.amount) || 0) : 0;
  }

  // Fetch all loans & repayments for accurate loan/repayment type labeling and party info
  const loanByTxId = new Map();
  sqlite.prepare('SELECT id, direction, partner, person_name, tx_id FROM loans WHERE tx_id IS NOT NULL').all().forEach(l => {
    loanByTxId.set(l.tx_id, l);
  });
  const repByTxId = new Map();
  sqlite.prepare('SELECT id, loan_id, partner, person_name, tx_id FROM loan_repayments WHERE tx_id IS NOT NULL').all().forEach(r => {
    repByTxId.set(r.tx_id, r);
  });

  // Fetch all transactions affecting this account (or all accounts when accId === 'all')
  const rawRows = isAllAccounts
    ? sqlite.prepare('SELECT * FROM transactions').all()
    : sqlite.prepare(`
        SELECT * FROM transactions
        WHERE account_id = ? OR (type = 'transfer' AND to_account_id = ?)
      `).all(accId, accId);

  // Enrich with canonical chronological sort keys
  const enriched = rawRows.map(tx => {
    const ts = parseMovementTimestamp(tx.date, tx.created_at);
    const amountIQD = rowAmountIQD(tx);
    let moneyIn = 0;
    let moneyOut = 0;
    let counterpartyAccountId = null;

    if (tx.type === 'income') {
      moneyIn = amountIQD;
    } else if (tx.type === 'expense' || tx.type === 'withdrawal') {
      moneyOut = amountIQD;
    } else if (tx.type === 'transfer') {
      if (isAllAccounts) {
        // Internal transfer between own accounts has 0 net effect on consolidated treasury balance
        moneyIn = 0;
        moneyOut = 0;
        counterpartyAccountId = tx.to_account_id || null;
      } else if (tx.account_id === accId) {
        moneyOut = amountIQD;
        counterpartyAccountId = tx.to_account_id || null;
      } else if (tx.to_account_id === accId) {
        moneyIn = amountIQD;
        counterpartyAccountId = tx.account_id || null;
      }
    }

    const linkedLoan = loanByTxId.get(tx.id) || null;
    const linkedRep = repByTxId.get(tx.id) || null;
    const movementType = classifyMovementType(tx, accId, linkedLoan, linkedRep);
    const sourceMeta = ACCOUNT_META[tx.account_id];
    const destMeta = tx.to_account_id ? ACCOUNT_META[tx.to_account_id] : null;
    const accountLabel = tx.type === 'transfer'
      ? `${sourceMeta ? sourceMeta.shortName : tx.account_id} → ${destMeta ? destMeta.shortName : (tx.to_account_id || '')}`
      : (sourceMeta ? sourceMeta.shortName : tx.account_id);
    const counterpartyAccountName = counterpartyAccountId && ACCOUNT_META[counterpartyAccountId]
      ? ACCOUNT_META[counterpartyAccountId].name
      : (counterpartyAccountId ? counterpartyAccountId.toUpperCase() : '');

    return {
      id: tx.id,
      refNumber: tx.ref_number || '',
      reference: tx.ref_number || tx.id,
      rawType: tx.type,
      movementType,
      category: tx.category || 'General Operations',
      partner: tx.partner || '',
      partyName: (linkedLoan && linkedLoan.person_name) || (linkedRep && linkedRep.person_name) || '',
      description: tx.notes || '',
      accountId: tx.account_id,
      accountLabel,
      toAccountId: tx.to_account_id || null,
      counterpartyAccountId,
      counterpartyAccountName,
      originalAmount: Number(tx.amount) || 0,
      originalCurrency: tx.currency === 'USD' ? 'USD' : 'IQD',
      exchangeRate: Number(tx.exchange_rate) > 0
        ? Number(tx.exchange_rate)
        : (tx.currency === 'USD'
          ? (Number(tx.amount) > 0 && Number(tx.amount_iqd) > 0 ? Number(tx.amount_iqd) / Number(tx.amount) : 1500)
          : null),
      amountIQD,
      moneyIn,
      moneyOut,
      date: tx.date,
      localDate: ts.localDate,
      localTime: ts.localTime,
      displayDateTime: ts.displayDateTime,
      sortMs: ts.sortMs,
      createdAt: tx.created_at || '',
      createdBy: tx.created_by || '',
      linkedLoanId: linkedLoan ? linkedLoan.id : (linkedRep ? linkedRep.loan_id : null),
      linkedRepaymentId: linkedRep ? linkedRep.id : null
    };
  });

  // Strict chronological ordering (actual movement date/time -> posting created_at -> stable tx id)
  enriched.sort((a, b) => {
    if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
    const ca = String(a.createdAt || '');
    const cb = String(b.createdAt || '');
    if (ca !== cb) return ca < cb ? -1 : 1;
    return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0);
  });

  // Compute exact running balance across ALL chronological history
  let running = originalOpeningBalance;
  let periodOpeningBalance = originalOpeningBalance;
  let periodTotalMoneyIn = 0;
  let periodTotalMoneyOut = 0;
  const periodRows = [];

  for (const row of enriched) {
    const balanceBefore = running;
    const balanceAfter = balanceBefore + row.moneyIn - row.moneyOut;
    running = balanceAfter;

    const fullRow = {
      ...row,
      balanceBefore,
      balanceAfter
    };

    if (from && row.localDate < from) {
      // Prior movement before selected From Date rolls into the period Opening Balance
      periodOpeningBalance = balanceAfter;
    } else if (to && row.localDate > to) {
      // Future movement after selected To Date is excluded from this period statement
      continue;
    } else {
      periodTotalMoneyIn += row.moneyIn;
      periodTotalMoneyOut += row.moneyOut;
      periodRows.push(fullRow);
    }
  }

  const periodClosingBalance = periodOpeningBalance + periodTotalMoneyIn - periodTotalMoneyOut;
  const periodNetMovement = periodTotalMoneyIn - periodTotalMoneyOut;
  const currentTreasuryBalance = isAllAccounts
    ? Object.values(erpDb.allAccountBalances()).reduce((s, v) => s + (Number(v) || 0), 0)
    : erpDb.accountBalance(accId);
  const allTimeEndingBalance = running;
  const reconcilesWithTreasury = Math.abs(allTimeEndingBalance - currentTreasuryBalance) < 0.01;

  // Apply visual sort order ONLY AFTER running balances are locked
  const sortOrder = sort === 'desc' ? 'desc' : 'asc';
  const displayRows = sortOrder === 'desc' ? [...periodRows].reverse() : periodRows;

  const firstTxDate = enriched.length > 0 ? enriched[0].localDate : '';
  const lastTxDate = enriched.length > 0 ? enriched[enriched.length - 1].localDate : '';
  const nowTz = formatInBusinessTz(new Date());

  return {
    account: {
      ...account,
      originalOpeningBalance,
      currentTreasuryBalance,
      allTimeEndingBalance,
      reconcilesWithTreasury
    },
    period: {
      fromDate: from || null,
      toDate: to || null,
      displayFrom: from || firstTxDate || 'Beginning',
      displayTo: to || nowTz.localDate,
      isFiltered: Boolean(from || to),
      timezone: BUSINESS_TIMEZONE
    },
    summary: {
      openingBalance: periodOpeningBalance,
      totalMoneyIn: periodTotalMoneyIn,
      totalMoneyOut: periodTotalMoneyOut,
      netMovement: periodNetMovement,
      closingBalance: periodClosingBalance,
      transactionCount: periodRows.length,
      currency: account.currency
    },
    sort: sortOrder,
    generatedAt: `${nowTz.localDate} ${nowTz.localTimeFull}`,
    transactions: displayRows
  };
}

// ==========================================
// CHROMIUM / EDGE AUTO-DETECTION & VECTOR PDF GENERATOR
// ==========================================
let sharedBrowser = null;

function findBrowserExecutable() {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch (_) {}
  }
  return null;
}

async function getPdfBrowser() {
  if (sharedBrowser && sharedBrowser.connected) return sharedBrowser;
  const puppeteer = require('puppeteer-core');
  const executablePath = findBrowserExecutable();
  if (!executablePath) {
    throw new Error('No Chromium/Chrome/Edge executable found on server for PDF generation. Set CHROME_EXECUTABLE_PATH.');
  }
  sharedBrowser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
  });
  sharedBrowser.on('disconnected', () => { sharedBrowser = null; });
  return sharedBrowser;
}

function formatIqdSigned(val) {
  const n = Math.round(Number(val) || 0);
  const abs = Math.abs(n).toLocaleString('en-US');
  return n < 0 ? `-${abs} IQD` : `${abs} IQD`;
}

function buildStatementHtml(statement, { generatedBy = '' } = {}) {
  const { account, period, summary, transactions, generatedAt } = statement;
  const periodLabel = period.isFiltered
    ? `${period.fromDate || period.displayFrom} to ${period.toDate || period.displayTo}`
    : `All Time (Up to ${period.displayTo})`;

  const renderPdfMovementAmount = (tx, direction) => {
    const isIn = direction === 'in';
    const iqdVal = isIn ? tx.moneyIn : tx.moneyOut;
    if (!(iqdVal > 0)) return '<span class="muted">—</span>';
    const sign = isIn ? '+' : '-';
    const cls = isIn ? 'amt-in' : 'amt-out';
    if (tx.originalCurrency === 'USD') {
      const rateStr = tx.exchangeRate > 0 ? `Rate: 1 USD = ${formatNumberOnly(tx.exchangeRate)} IQD` : '';
      return `
        <div class="${cls} amt-primary">${sign}${escapeHtml(formatUsdOnly(tx.originalAmount))}</div>
        <div class="amt-secondary">${sign}${escapeHtml(formatIqdSuffix(iqdVal))}</div>
        ${rateStr ? `<div class="amt-rate">${escapeHtml(rateStr)}</div>` : ''}
      `;
    }
    const approxUsd = tx.exchangeRate > 0 ? `≈ ${formatUsdOnly(iqdVal / tx.exchangeRate)}` : '';
    return `
      <div class="${cls} amt-primary">${sign}${escapeHtml(formatIqdSuffix(iqdVal))}</div>
      ${approxUsd ? `<div class="amt-secondary">${escapeHtml(approxUsd)}</div>` : ''}
    `;
  };

  const rowsHtml = transactions.map((tx) => {
    const detailParts = [];
    if (account.id === 'all' && tx.accountLabel) {
      if (tx.rawType === 'transfer') {
        const srcMeta = ACCOUNT_META[tx.accountId];
        const dstMeta = tx.toAccountId ? ACCOUNT_META[tx.toAccountId] : null;
        const srcName = srcMeta ? srcMeta.shortName : tx.accountId;
        const dstName = dstMeta ? dstMeta.shortName : (tx.toAccountId || '');
        if (tx.originalCurrency === 'USD') {
          const usdStr = formatUsdOnly(tx.originalAmount);
          const iqdStr = formatIqdSuffix(tx.amountIQD);
          detailParts.push(`Transfer: ${escapeHtml(srcName)} (-${escapeHtml(usdStr)} / -${escapeHtml(iqdStr)}) → ${escapeHtml(dstName)} (+${escapeHtml(usdStr)} / +${escapeHtml(iqdStr)})`);
          if (tx.exchangeRate > 0) detailParts.push(`Exchange rate: 1 USD = ${formatNumberOnly(tx.exchangeRate)} IQD`);
        } else {
          const iqdStr = formatIqdSuffix(tx.amountIQD);
          detailParts.push(`Transfer: ${escapeHtml(srcName)} (-${escapeHtml(iqdStr)}) → ${escapeHtml(dstName)} (+${escapeHtml(iqdStr)})`);
        }
      } else {
        detailParts.push(`Account: ${escapeHtml(tx.accountLabel)}`);
      }
    }
    if (tx.partner) detailParts.push(`Partner: ${escapeHtml(tx.partner)}`);
    if (tx.partyName && tx.partyName.toLowerCase() !== String(tx.partner || '').toLowerCase()) {
      detailParts.push(`Party: ${escapeHtml(tx.partyName)}`);
    }
    if (account.id !== 'all' && tx.counterpartyAccountName) {
      const dirArrow = tx.rawType === 'transfer'
        ? (tx.moneyOut > 0 ? `To: ${escapeHtml(tx.counterpartyAccountName)}` : `From: ${escapeHtml(tx.counterpartyAccountName)}`)
        : escapeHtml(tx.counterpartyAccountName);
      detailParts.push(dirArrow);
    }

    const hasMemo = tx.description && tx.description.trim() !== '';
    const descHtml = hasMemo
      ? `<div class="tx-memo" dir="auto">${escapeHtml(tx.description).replace(/\r?\n/g, '<br/>')}</div>`
      : '';

    return `
      <tr>
        <td class="col-date">
          <div class="date-main">${escapeHtml(tx.localDate)}</div>
          <div class="date-time">${escapeHtml(tx.localTime)}</div>
        </td>
        <td class="col-desc">
          <div class="tx-head">
            <span class="tx-ref">${escapeHtml(tx.reference)}</span>
            <span class="sep">&middot;</span>
            <span class="tx-type">${escapeHtml(tx.movementType)}</span>
            <span class="sep">&middot;</span>
            <span class="tx-cat">${escapeHtml(tx.category)}</span>
          </div>
          ${descHtml}
          ${detailParts.length > 0 ? `<div class="tx-meta">${detailParts.join(' &nbsp;&middot;&nbsp; ')}</div>` : ''}
        </td>
        <td class="col-num">${renderPdfMovementAmount(tx, 'in')}</td>
        <td class="col-num">${renderPdfMovementAmount(tx, 'out')}</td>
        <td class="col-bal ${tx.balanceAfter < 0 ? 'amt-neg' : ''}">${escapeHtml(formatIqdSigned(tx.balanceAfter))}</td>
      </tr>
    `;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Account Statement — ${escapeHtml(account.name)}</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 15mm 13mm 18mm 13mm;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #111827;
      font-family: 'Segoe UI', 'Tahoma', 'Arial', 'Noto Sans Arabic', sans-serif;
      font-size: 8.8pt;
      line-height: 1.42;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }

    /* Header */
    .statement-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 20px;
      padding-bottom: 12px;
      margin-bottom: 16px;
      border-bottom: 1.5px solid #711612;
    }
    .brand-col {
      flex: 1;
      min-width: 0;
    }
    .brand-name {
      margin: 0;
      font-size: 16pt;
      font-weight: 800;
      color: #711612;
      letter-spacing: -0.2px;
      line-height: 1.15;
    }
    .statement-title {
      margin: 4px 0 0 0;
      font-size: 10.5pt;
      font-weight: 600;
      color: #374151;
      letter-spacing: 0.6px;
      text-transform: uppercase;
    }
    .meta-table {
      border-collapse: collapse;
      font-size: 8pt;
      width: auto;
      min-width: 245px;
    }
    .meta-table td {
      padding: 1.5px 0;
      border: none;
      vertical-align: baseline;
    }
    .meta-k {
      color: #6b7280;
      font-weight: 600;
      padding-right: 12px !important;
      white-space: nowrap;
    }
    .meta-v {
      color: #111827;
      font-weight: 700;
      text-align: right;
      white-space: nowrap;
    }

    /* Financial Summary (4 Neutral Boxes) */
    .summary-grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 10px;
      margin-bottom: 16px;
    }
    .summary-box {
      background: #ffffff;
      border: 1px solid #d1d5db;
      border-radius: 4px;
      padding: 9px 11px;
    }
    .summary-box.closing {
      border-top: 2px solid #711612;
    }
    .summary-label {
      font-size: 7pt;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.45px;
      color: #6b7280;
      margin-bottom: 4px;
    }
    .summary-value {
      font-family: 'Consolas', 'Segoe UI', monospace;
      font-size: 9.8pt;
      font-weight: 800;
      color: #111827;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .summary-box.closing .summary-label {
      color: #711612;
    }
    .summary-box.closing .summary-value {
      color: #711612;
    }

    /* Ledger Table */
    table.ledger {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      font-size: 8.2pt;
    }
    table.ledger thead {
      display: table-header-group;
    }
    table.ledger tr {
      break-inside: avoid;
      page-break-inside: avoid;
    }
    table.ledger th {
      background: #ffffff;
      color: #711612;
      font-size: 7.3pt;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.45px;
      padding: 7px 6px;
      text-align: left;
      border-top: 1px solid #d1d5db;
      border-bottom: 1.5px solid #711612;
    }
    table.ledger th.col-num,
    table.ledger th.col-bal {
      text-align: right;
    }
    table.ledger td {
      padding: 7px 6px;
      border-bottom: 1px solid #e5e7eb;
      vertical-align: top;
      word-wrap: break-word;
      overflow-wrap: break-word;
    }

    .col-date { width: 11.5%; }
    .col-desc { width: 37.5%; }
    .col-num { width: 17.5%; text-align: right; font-variant-numeric: tabular-nums; }
    .col-bal {
      width: 16%;
      text-align: right;
      font-family: 'Consolas', 'Courier New', monospace;
      font-size: 8pt;
      font-weight: 700;
      color: #111827;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .date-main {
      font-family: 'Consolas', 'Courier New', monospace;
      font-size: 7.8pt;
      font-weight: 600;
      color: #111827;
      white-space: nowrap;
    }
    .date-time {
      font-family: 'Consolas', 'Courier New', monospace;
      font-size: 7pt;
      color: #6b7280;
      margin-top: 1px;
    }

    .tx-head {
      font-size: 7.6pt;
      line-height: 1.3;
      color: #374151;
    }
    .tx-ref {
      font-family: 'Consolas', 'Courier New', monospace;
      font-weight: 700;
      color: #111827;
    }
    .tx-type {
      font-weight: 700;
      color: #1f2937;
    }
    .tx-cat {
      color: #4b5563;
      font-weight: 600;
    }
    .sep {
      color: #9ca3af;
      margin: 0 3px;
    }
    .tx-memo {
      margin-top: 3px;
      font-size: 8.1pt;
      color: #111827;
      line-height: 1.4;
      unicode-bidi: plaintext;
      text-align: left;
    }
    .tx-meta {
      margin-top: 2.5px;
      font-size: 7pt;
      color: #6b7280;
      line-height: 1.35;
    }

    .amt-primary {
      font-family: 'Consolas', 'Courier New', monospace;
      font-size: 8pt;
      font-weight: 700;
      line-height: 1.28;
      white-space: nowrap;
    }
    .amt-secondary {
      font-family: 'Consolas', 'Courier New', monospace;
      font-size: 7.1pt;
      color: #4b5563;
      margin-top: 1.5px;
      white-space: nowrap;
    }
    .amt-rate {
      font-size: 6.4pt;
      color: #6b7280;
      margin-top: 1px;
      white-space: nowrap;
    }
    .amt-in { color: #065f46; }
    .amt-out { color: #991b1b; }
    .amt-neg { color: #991b1b; }
    .muted { color: #9ca3af; font-family: 'Consolas', monospace; }

    /* Opening & Closing Rows */
    tr.opening-row td {
      background: #fafafa;
      border-bottom: 1px solid #d1d5db;
      padding-top: 7px;
      padding-bottom: 7px;
    }
    .opening-title {
      font-weight: 700;
      color: #111827;
      font-size: 8.1pt;
    }
    .opening-sub {
      font-size: 7pt;
      color: #6b7280;
      margin-top: 1px;
    }
    tr.closing-row td {
      background: #ffffff;
      border-top: 1.5px solid #711612;
      border-bottom: 1.5px solid #711612;
      padding-top: 8px;
      padding-bottom: 8px;
      font-weight: 800;
      color: #111827;
    }
    tr.closing-row .closing-label {
      color: #711612;
      font-size: 8.2pt;
      letter-spacing: 0.2px;
    }
    tr.closing-row .closing-sub {
      font-size: 7pt;
      font-weight: 600;
      color: #6b7280;
      margin-top: 1px;
    }
    tr.closing-row .col-num,
    tr.closing-row .col-bal {
      font-family: 'Consolas', 'Courier New', monospace;
      font-size: 8.1pt;
      font-weight: 800;
      white-space: nowrap;
    }
    tr.closing-row .col-bal {
      color: #711612;
    }

    tr.empty-row td {
      text-align: center;
      color: #6b7280;
      padding: 20px 10px;
      font-style: italic;
    }

    .statement-footnote {
      margin-top: 12px;
      padding-top: 8px;
      border-top: 1px solid #e5e7eb;
      font-size: 7.2pt;
      color: #6b7280;
      display: flex;
      justify-content: space-between;
      gap: 12px;
    }
  </style>
</head>
<body>
  <header class="statement-header">
    <div class="brand-col">
      <h1 class="brand-name">Order Center ERP</h1>
      <div class="statement-title">Account Statement</div>
    </div>
    <table class="meta-table">
      <tr><td class="meta-k">Account Name</td><td class="meta-v">${escapeHtml(account.name)}</td></tr>
      <tr><td class="meta-k">Account Currency</td><td class="meta-v">${escapeHtml(account.currency)}</td></tr>
      <tr><td class="meta-k">Statement Period</td><td class="meta-v">${escapeHtml(periodLabel)}</td></tr>
      <tr><td class="meta-k">Generated Date</td><td class="meta-v">${escapeHtml(generatedAt)}</td></tr>
      <tr><td class="meta-k">Prepared By</td><td class="meta-v">${escapeHtml(generatedBy || 'Authorized User')}</td></tr>
    </table>
  </header>

  <section class="summary-grid">
    <div class="summary-box">
      <div class="summary-label">Opening Balance</div>
      <div class="summary-value">${escapeHtml(formatIqdSigned(summary.openingBalance))}</div>
    </div>
    <div class="summary-box">
      <div class="summary-label">Total Money In</div>
      <div class="summary-value">${escapeHtml(formatIqdSigned(summary.totalMoneyIn))}</div>
    </div>
    <div class="summary-box">
      <div class="summary-label">Total Money Out</div>
      <div class="summary-value">${escapeHtml(formatIqdSigned(summary.totalMoneyOut))}</div>
    </div>
    <div class="summary-box closing">
      <div class="summary-label">Closing Balance</div>
      <div class="summary-value">${escapeHtml(formatIqdSigned(summary.closingBalance))}</div>
    </div>
  </section>

  <table class="ledger">
    <thead>
      <tr>
        <th class="col-date">Date</th>
        <th class="col-desc">Reference / Description</th>
        <th class="col-num">Money In</th>
        <th class="col-num">Money Out</th>
        <th class="col-bal">Balance</th>
      </tr>
    </thead>
    <tbody>
      <tr class="opening-row">
        <td class="col-date"><div class="date-main">${escapeHtml(period.displayFrom)}</div></td>
        <td class="col-desc">
          <div class="opening-title">Opening Balance</div>
          <div class="opening-sub">${period.fromDate ? `Brought forward prior to ${escapeHtml(period.fromDate)}` : 'Initial account opening balance'}</div>
        </td>
        <td class="col-num"><span class="muted">—</span></td>
        <td class="col-num"><span class="muted">—</span></td>
        <td class="col-bal ${summary.openingBalance < 0 ? 'amt-neg' : ''}">${escapeHtml(formatIqdSigned(summary.openingBalance))}</td>
      </tr>
      ${transactions.length > 0 ? rowsHtml : `<tr class="empty-row"><td colspan="5">No transactions recorded for this account within the selected period.</td></tr>`}
      <tr class="closing-row">
        <td class="col-date"><div class="date-main">${escapeHtml(period.displayTo)}</div></td>
        <td class="col-desc">
          <div class="closing-label">Closing Balance</div>
          <div class="closing-sub">${summary.transactionCount.toLocaleString('en-US')} transaction${summary.transactionCount === 1 ? '' : 's'} &middot; ${escapeHtml(periodLabel)}</div>
        </td>
        <td class="col-num amt-in">${summary.totalMoneyIn > 0 ? `+${escapeHtml(formatIqdSuffix(summary.totalMoneyIn))}` : escapeHtml(formatIqdSigned(0))}</td>
        <td class="col-num amt-out">${summary.totalMoneyOut > 0 ? `-${escapeHtml(formatIqdSuffix(summary.totalMoneyOut))}` : escapeHtml(formatIqdSigned(0))}</td>
        <td class="col-bal ${summary.closingBalance < 0 ? 'amt-neg' : ''}">${escapeHtml(formatIqdSigned(summary.closingBalance))}</td>
      </tr>
    </tbody>
  </table>

  <div class="statement-footnote">
    <span>Balances are reconciled in ${escapeHtml(account.currency)}. USD transactions show the original USD amount, converted IQD equivalent, and recorded historical exchange rate.</span>
    <span>Timezone: ${escapeHtml(period.timezone)}</span>
  </div>
</body>
</html>`;
}

async function renderStatementPdf(statement, options = {}) {
  const browser = await getPdfBrowser();
  const page = await browser.newPage();
  try {
    const html = buildStatementHtml(statement, options);
    await page.setContent(html, { waitUntil: 'load' });
    const pdfUint8 = await page.pdf({
      format: 'A4',
      printBackground: true,
      displayHeaderFooter: true,
      margin: { top: '15mm', bottom: '18mm', left: '13mm', right: '13mm' },
      headerTemplate: '<div></div>',
      footerTemplate: `
        <div style="width:100%; font-family:'Segoe UI',Arial,sans-serif; font-size:7.5pt; color:#6b7280; padding:4px 13mm 0 13mm; display:flex; justify-content:space-between; align-items:center; border-top:1px solid #e5e7eb;">
          <span><strong style="color:#711612;">Order Center ERP</strong> &mdash; Account Statement</span>
          <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
        </div>
      `
    });
    return Buffer.from(pdfUint8);
  } finally {
    await page.close();
  }
}

async function closePdfBrowser() {
  if (sharedBrowser) {
    try { await sharedBrowser.close(); } catch (_) {}
    sharedBrowser = null;
  }
}

module.exports = {
  ACCOUNT_META,
  BUSINESS_TIMEZONE,
  buildAccountStatement,
  buildStatementHtml,
  renderStatementPdf,
  closePdfBrowser
};
