const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const pino = require('pino');

const DEFAULT_SENDER_PHONE = '07511946651';
const DEFAULT_SENDER_E164 = '+9647511946651';
const DEFAULT_API_VERSION = 'v22.0';

const ACCOUNT_NAMES = {
  fib: 'FIB (First Iraqi Bank)',
  cihan: 'Cihan Bank',
  qi: 'Qi Card',
  hyperpost: 'Hyper Post',
  cash: 'Cash Safe (Drawer)'
};

const ALL_CATEGORIES = [
  { key: 'transactions', label: 'New Transactions', description: 'Income & expense entries', adminOnly: false },
  { key: 'updates', label: 'Transaction Updates', description: 'Modified financial entries with before/after diff', adminOnly: false },
  { key: 'reversals', label: 'Reversals / Deletions', description: 'Deleted or reversed transactions', adminOnly: false },
  { key: 'transfers', label: 'Money Transfers', description: 'Internal transfers between accounts', adminOnly: false },
  { key: 'loans', label: 'Loans & Repayments', description: 'Loan created, updated, repaid, or reversed', adminOnly: false },
  { key: 'partner_equity', label: 'Partner Equity & Drawings', description: 'Partner capital, withdrawals, and equity changes', adminOnly: false },
  { key: 'opening_balances', label: 'Opening Balances', description: 'Account opening balance modifications (Admin only)', adminOnly: true },
  { key: 'other_financial', label: 'Other Financial Changes', description: 'Exchange rate, restore, bulk clear, or reset (Admin only)', adminOnly: true }
];

const ALL_CATEGORY_KEYS = ALL_CATEGORIES.map(c => c.key);
const ADMIN_ONLY_CATEGORIES = new Set(ALL_CATEGORIES.filter(c => c.adminOnly).map(c => c.key));

function allowedCategoriesForRole(role) {
  if (role === 'admin') return [...ALL_CATEGORY_KEYS];
  return ALL_CATEGORIES.filter(c => !c.adminOnly).map(c => c.key);
}

// ==========================================
// ENCRYPTION FOR STORED PROVIDER TOKENS
// ==========================================
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
const keyPath = path.join(dataDir, '.wa_secret.key');

function getEncryptionKey() {
  if (process.env.WHATSAPP_ENCRYPTION_KEY) {
    return crypto.createHash('sha256').update(process.env.WHATSAPP_ENCRYPTION_KEY).digest();
  }
  if (!fs.existsSync(keyPath)) {
    const raw = crypto.randomBytes(32);
    try {
      fs.writeFileSync(keyPath, raw.toString('hex'), { mode: 0o600 });
    } catch (_) {
      fs.writeFileSync(keyPath, raw.toString('hex'));
    }
    return raw;
  }
  const hex = fs.readFileSync(keyPath, 'utf8').trim();
  return Buffer.from(hex, 'hex').length === 32
    ? Buffer.from(hex, 'hex')
    : crypto.createHash('sha256').update(hex).digest();
}

function encryptSecret(plaintext) {
  if (!plaintext) return '';
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecret(encoded) {
  if (!encoded) return '';
  try {
    const parts = String(encoded).split(':');
    if (parts.length !== 3) return '';
    const key = getEncryptionKey();
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const data = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch (_) {
    return '';
  }
}

// ==========================================
// PHONE NORMALIZATION & VALIDATION (E.164)
// ==========================================
function normalizeToE164(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;
  let cleaned = raw.replace(/[\s\-()]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  }
  if (cleaned.startsWith('+')) {
    const digits = cleaned.slice(1).replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) return null;
    return '+' + digits;
  }
  const digits = cleaned.replace(/\D/g, '');
  if (!digits) return null;
  // Iraqi local mobile numbers: 07XXXXXXXXX (11 digits) -> +9647XXXXXXXXX
  if (digits.length === 11 && digits.startsWith('07')) {
    return '+964' + digits.slice(1);
  }
  // Iraqi without leading 0: 7XXXXXXXXX (10 digits) -> +9647XXXXXXXXX
  if (digits.length === 10 && digits.startsWith('7')) {
    return '+964' + digits;
  }
  // Already starts with 964
  if (digits.startsWith('964') && digits.length >= 12 && digits.length <= 14) {
    return '+' + digits;
  }
  if (digits.length >= 8 && digits.length <= 15) {
    return '+' + digits;
  }
  return null;
}

function toMetaPhoneDigits(e164) {
  const norm = normalizeToE164(e164);
  return norm ? norm.replace(/^\+/, '') : null;
}

// ==========================================
// FORMATTING HELPERS
// ==========================================
function accountDisplayName(accountId) {
  if (!accountId) return '—';
  return ACCOUNT_NAMES[accountId] || String(accountId).toUpperCase();
}

function formatNumber(val, currency = 'IQD') {
  const n = Number(val);
  if (!Number.isFinite(n)) return '0';
  if (currency === 'USD') {
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  return Math.round(n).toLocaleString('en-US');
}

function formatSignedNumber(val, currency = 'IQD') {
  const n = Number(val) || 0;
  const prefix = n > 0 ? '+' : (n < 0 ? '-' : '');
  return `${prefix}${formatNumber(Math.abs(n), currency)}`;
}

// CRITICAL: Preserve exact original user memo (Kurdish, Arabic, English, line breaks); never summarize or truncate.
function formatNote(note) {
  if (note === null || note === undefined) return 'تێبینی تۆمار نەکراوە';
  const str = String(note);
  if (str.trim() === '') return 'تێبینی تۆمار نەکراوە';
  return str;
}

function formatAmountDisplay(amount, currency = 'IQD', exchangeRate = 1500, amountIQD = null) {
  const curr = currency === 'USD' ? 'USD' : 'IQD';
  const primary = `${formatNumber(amount, curr)} ${curr}`;
  if (curr === 'USD') {
    const rate = Number(exchangeRate) || 1500;
    const iqd = amountIQD !== null && amountIQD !== undefined ? Number(amountIQD) : Math.round(Number(amount) * rate);
    return `${primary} (1 USD = ${formatNumber(rate, 'IQD')} IQD → ${formatNumber(iqd, 'IQD')} IQD)`;
  }
  return primary;
}

function cleanOptionalPartner(partner) {
  if (!partner) return '';
  const s = String(partner).trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'none' || low === 'company' || low === 'general' || low === '—' || low === '-') return '';
  return s;
}

function cleanOptionalRef(refNumber) {
  if (!refNumber) return '';
  const s = String(refNumber).trim();
  return s || '';
}

function extractDateAndTime(rawDate) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const fallbackDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const fallbackTime = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

  if (!rawDate) return { date: fallbackDate, time: fallbackTime };
  const s = String(rawDate).trim();
  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}(?::\d{2})?)/);
  if (isoMatch) {
    return { date: isoMatch[1], time: isoMatch[2] };
  }
  const dateOnlyMatch = s.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateOnlyMatch) {
    return { date: dateOnlyMatch[1], time: fallbackTime };
  }
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    return {
      date: `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`,
      time: `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`
    };
  }
  return { date: fallbackDate, time: fallbackTime };
}

function txTypeLabel(tx) {
  if (!tx) return 'Transaction';
  const cat = (tx.category || '').trim();
  switch (tx.type) {
    case 'income': return cat ? `Income (${cat})` : 'Income';
    case 'expense': return cat ? `Expense (${cat})` : 'Expense';
    case 'transfer': return 'Money Transfer';
    case 'withdrawal': return cat ? `Partner Equity / Drawing (${cat})` : 'Partner Equity / Drawing';
    default: return tx.type || 'Transaction';
  }
}

function isPartnerEquityTransaction(tx) {
  if (!tx) return false;
  if (tx.type === 'withdrawal') return true;
  const cat = String(tx.category || '').toLowerCase();
  return cat.includes('equity') || cat.includes('capital') || cat.includes('partner') || cat.includes('drawing') || cat.includes('dividend');
}

function generateId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

// ==========================================
// KURDISH SORANI WHATSAPP MESSAGE BUILDERS
// ==========================================

// MESSAGE A — INCOME
function buildIncomeMessage({
  amount,
  currency = 'IQD',
  exchangeRate = 1500,
  amountIQD = null,
  accountName,
  previousBalance,
  newBalance,
  accountingCategory,
  associatedPartner,
  referenceNumber,
  transactionMemo,
  transactionDate,
  transactionTime,
  performedBy
}) {
  const lines = [
    '🟢 *Order Center ERP*',
    '',
    '📢 *ئاگادارکردنەوەی داهاتی نوێ*',
    '',
    `💰 بڕی پارە: ${formatAmountDisplay(amount, currency, exchangeRate, amountIQD)}`,
    '',
    `🏦 حساب: ${accountName}`,
    '',
    `📊 باڵانسی پێشوو: ${formatNumber(previousBalance, 'IQD')} IQD`,
    '',
    `💳 باڵانسی نوێ: ${formatNumber(newBalance, 'IQD')} IQD`,
    '',
    `📂 پۆلی حسابداری: ${accountingCategory || 'General Operations'}`
  ];

  const partnerClean = cleanOptionalPartner(associatedPartner);
  if (partnerClean) {
    lines.push('', `👤 هاوبەشی پەیوەندیدار: ${partnerClean}`);
  }
  const refClean = cleanOptionalRef(referenceNumber);
  if (refClean) {
    lines.push('', `🧾 ژمارەی مەرجەع: ${refClean}`);
  }

  lines.push(
    '',
    '📝 *تێبینی:*',
    formatNote(transactionMemo),
    '',
    `📅 بەروار: ${transactionDate}`,
    '',
    `🕒 کات: ${transactionTime}`,
    '',
    `👨‍💻 تۆمارکراوە لەلایەن: ${performedBy}`,
    '',
    '━━━━━━━━━━━━',
    'Order Center ERP'
  );
  return lines.join('\n');
}

// MESSAGE B — EXPENSE (and Partner Drawing)
function buildExpenseMessage({
  amount,
  currency = 'IQD',
  exchangeRate = 1500,
  amountIQD = null,
  accountName,
  previousBalance,
  newBalance,
  accountingCategory,
  associatedPartner,
  referenceNumber,
  transactionMemo,
  transactionDate,
  transactionTime,
  performedBy,
  isWithdrawal = false
}) {
  const title = isWithdrawal ? '📢 *ئاگادارکردنەوەی ڕاکێشانی هاوبەش*' : '📢 *ئاگادارکردنەوەی خەرجی نوێ*';
  const lines = [
    '🔴 *Order Center ERP*',
    '',
    title,
    '',
    `💸 بڕی پارە: ${formatAmountDisplay(amount, currency, exchangeRate, amountIQD)}`,
    '',
    `🏦 پارە دەرچووە لە حسابی: ${accountName}`,
    '',
    `📊 باڵانسی پێشوو: ${formatNumber(previousBalance, 'IQD')} IQD`,
    '',
    `💳 باڵانسی نوێ: ${formatNumber(newBalance, 'IQD')} IQD`,
    '',
    `📂 پۆلی حسابداری: ${accountingCategory || 'General Operations'}`
  ];

  const partnerClean = cleanOptionalPartner(associatedPartner);
  if (partnerClean) {
    lines.push('', `👤 هاوبەشی پەیوەندیدار: ${partnerClean}`);
  }
  const refClean = cleanOptionalRef(referenceNumber);
  if (refClean) {
    lines.push('', `🧾 ژمارەی مەرجەع: ${refClean}`);
  }

  lines.push(
    '',
    '📝 *تێبینی:*',
    formatNote(transactionMemo),
    '',
    `📅 بەروار: ${transactionDate}`,
    '',
    `🕒 کات: ${transactionTime}`,
    '',
    `👨‍💻 تۆمارکراوە لەلایەن: ${performedBy}`,
    '',
    '━━━━━━━━━━━━',
    'Order Center ERP'
  );
  return lines.join('\n');
}

// MESSAGE C — TRANSFER
function buildTransferMessage({
  amount,
  currency = 'IQD',
  exchangeRate = 1500,
  amountIQD = null,
  sourceAccount,
  sourcePreviousBalance,
  sourceNewBalance,
  destinationAccount,
  destinationPreviousBalance,
  destinationNewBalance,
  referenceNumber,
  transactionMemo,
  transactionDate,
  transactionTime,
  performedBy
}) {
  const lines = [
    '🔵 *Order Center ERP*',
    '',
    '📢 *ئاگادارکردنەوەی گواستنەوەی پارە*',
    '',
    `💵 بڕی گواستراوە: ${formatAmountDisplay(amount, currency, exchangeRate, amountIQD)}`,
    '',
    '📤 *لە حسابی:*',
    sourceAccount,
    '',
    `📊 باڵانسی پێشووی حسابی نێرەر: ${formatNumber(sourcePreviousBalance, 'IQD')} IQD`,
    '',
    `💳 باڵانسی نوێی حسابی نێرەر: ${formatNumber(sourceNewBalance, 'IQD')} IQD`,
    '',
    '📥 *بۆ حسابی:*',
    destinationAccount,
    '',
    `📊 باڵانسی پێشووی حسابی وەرگر: ${formatNumber(destinationPreviousBalance, 'IQD')} IQD`,
    '',
    `💳 باڵانسی نوێی حسابی وەرگر: ${formatNumber(destinationNewBalance, 'IQD')} IQD`
  ];

  const refClean = cleanOptionalRef(referenceNumber);
  if (refClean) {
    lines.push('', `🧾 ژمارەی مەرجەع: ${refClean}`);
  }

  lines.push(
    '',
    '📝 *تێبینی:*',
    formatNote(transactionMemo),
    '',
    `📅 بەروار: ${transactionDate}`,
    '',
    `🕒 کات: ${transactionTime}`,
    '',
    `👨‍💻 تۆمارکراوە لەلایەن: ${performedBy}`,
    '',
    '━━━━━━━━━━━━',
    'Order Center ERP'
  );
  return lines.join('\n');
}

// Backward-compatible alias for generic Message A
const buildMessageA = buildIncomeMessage;

// MESSAGE UPDATE — TRANSACTION UPDATED
function buildMessageB({
  transactionId,
  transactionType,
  oldAmount,
  oldCurrency,
  newAmount,
  newCurrency,
  changedFields,
  associatedPartner,
  referenceNumber,
  transactionNote,
  performedBy,
  date,
  time
}) {
  const lines = [
    '🔄 *Order Center ERP*',
    '',
    '📢 *گۆڕانکارییەک لە مامەڵەیەکی دارایی ئەنجام درا.*',
    '',
    `🆔 ژمارەی مامەڵە: ${transactionId}`,
    '',
    `📋 جۆری مامەڵە: ${transactionType}`,
    '',
    `💰 بڕی پێشوو: ${formatNumber(oldAmount, oldCurrency)} ${oldCurrency}`,
    '',
    `💰 بڕی نوێ: ${formatNumber(newAmount, newCurrency)} ${newCurrency}`,
    '',
    '📊 *وردەکاری گۆڕانکاری:*',
    changedFields || 'Transaction details updated'
  ];

  const partnerClean = cleanOptionalPartner(associatedPartner);
  if (partnerClean) {
    lines.push('', `👤 هاوبەشی پەیوەندیدار: ${partnerClean}`);
  }
  const refClean = cleanOptionalRef(referenceNumber);
  if (refClean) {
    lines.push('', `🧾 ژمارەی مەرجەع: ${refClean}`);
  }

  lines.push(
    '',
    '📝 *تێبینی:*',
    formatNote(transactionNote),
    '',
    `👨‍💻 گۆڕاوە لەلایەن: ${performedBy}`,
    '',
    `📅 بەروار: ${date}`,
    '',
    `🕒 کات: ${time}`,
    '',
    '━━━━━━━━━━━━',
    'Order Center ERP'
  );
  return lines.join('\n');
}

// MESSAGE C — ACCOUNT BALANCE CHANGED
function buildMessageC({
  accountName,
  previousBalance,
  newBalance,
  difference,
  currency = 'IQD',
  changeReason,
  transactionNote,
  performedBy,
  date,
  time
}) {
  return [
    '🏦 Order Center ERP',
    '',
    '📢 باڵانسی حسابێک گۆڕاوە.',
    '',
    `🏦 ناوی حساب: ${accountName}`,
    '',
    `💰 باڵانسی پێشوو: ${formatNumber(previousBalance, currency)} ${currency}`,
    '',
    `💰 باڵانسی نوێ: ${formatNumber(newBalance, currency)} ${currency}`,
    '',
    `📊 جیاوازی: ${formatSignedNumber(difference, currency)} ${currency}`,
    '',
    `📋 هۆکاری گۆڕانکاری: ${changeReason}`,
    '',
    '📝 تێبینی:',
    formatNote(transactionNote),
    '',
    `👤 ئەنجامدراوە لەلایەن: ${performedBy}`,
    '',
    `📅 بەروار: ${date}`,
    '',
    `🕒 کات: ${time}`,
    '',
    'Order Center ERP'
  ].join('\n');
}

// MESSAGE LOAN A — COMPANY GIVES LOAN (Company -> Partner)
function buildLoanGivenMessage({
  amount,
  currency = 'IQD',
  partnerName,
  companyAccount,
  previousBalance,
  newBalance,
  accountCurrency = 'IQD',
  activeLoanBalance,
  activeLoanCurrency = 'IQD',
  memo,
  date,
  time,
  performedBy
}) {
  const amtFormatted = `${formatNumber(amount, currency)} ${currency}`;
  return [
    '🔴 *Order Center ERP*',
    '',
    `💸 *بڕی (${amtFormatted}) پارە لە کۆمپانیا وەرگیرا.*`,
    '',
    `👤 ناوی وەرگر: ${partnerName}`,
    '',
    `🏦 پارە دەرچووە لە حسابی: ${companyAccount}`,
    '',
    `💰 بڕی پارە: ${amtFormatted}`,
    '',
    `📊 باڵانسی پێشووی حساب: ${formatNumber(previousBalance, accountCurrency)} ${accountCurrency}`,
    '',
    `💳 باڵانسی نوێی حساب: ${formatNumber(newBalance, accountCurrency)} ${accountCurrency}`,
    '',
    `📌 کۆی قەرزی ماوەی هاوبەش: ${formatNumber(activeLoanBalance, activeLoanCurrency)} ${activeLoanCurrency}`,
    '',
    '📝 *تێبینی:*',
    formatNote(memo),
    '',
    `📅 بەروار: ${date}`,
    '',
    `🕒 کات: ${time}`,
    '',
    `👨‍💻 تۆمارکراوە لەلایەن: ${performedBy}`,
    '',
    '━━━━━━━━━━━━',
    'Order Center ERP'
  ].join('\n');
}

// MESSAGE LOAN B — COMPANY TAKES LOAN (Partner -> Company)
function buildLoanTakenMessage({
  amount,
  currency = 'IQD',
  partnerName,
  companyAccount,
  previousBalance,
  newBalance,
  accountCurrency = 'IQD',
  historicalIncomeBrought,
  partnerNetDue,
  reportingCurrency = 'IQD',
  memo,
  date,
  time,
  performedBy
}) {
  const amtFormatted = `${formatNumber(amount, currency)} ${currency}`;
  return [
    '🟢 *Order Center ERP*',
    '',
    `💰 *بڕی (${amtFormatted}) پارە درا بە کۆمپانیا.*`,
    '',
    `👤 پارەدەر: ${partnerName}`,
    '',
    `🏦 پارە چووەتە حسابی: ${companyAccount}`,
    '',
    `💵 بڕی پارە: ${amtFormatted}`,
    '',
    `📊 باڵانسی پێشووی حساب: ${formatNumber(previousBalance, accountCurrency)} ${accountCurrency}`,
    '',
    `💳 باڵانسی نوێی حساب: ${formatNumber(newBalance, accountCurrency)} ${accountCurrency}`,
    '',
    `📈 کۆی مێژوویی پارەی هێنراو: ${formatNumber(historicalIncomeBrought, reportingCurrency)} ${reportingCurrency}`,
    '',
    `📌 حسابی کۆتایی هاوبەش: ${formatNumber(partnerNetDue, reportingCurrency)} ${reportingCurrency}`,
    '',
    '📝 *تێبینی:*',
    formatNote(memo),
    '',
    `📅 بەروار: ${date}`,
    '',
    `🕒 کات: ${time}`,
    '',
    `👨‍💻 تۆمارکراوە لەلایەن: ${performedBy}`,
    '',
    '━━━━━━━━━━━━',
    'Order Center ERP'
  ].join('\n');
}

// MESSAGE LOAN C — PARTNER LOAN PAY BACK (Partner repays Company for a 'given' loan ONLY)
function buildLoanPaybackMessage({
  amount,
  currency = 'IQD',
  partnerName,
  companyAccount,
  previousDebt,
  remainingDebt,
  previousBalance,
  newBalance,
  accountCurrency = 'IQD',
  memo,
  date,
  time,
  performedBy
}) {
  const amtFormatted = `${formatNumber(amount, currency)} ${currency}`;
  return [
    '🔵 *Order Center ERP*',
    '',
    `💵 *بڕی (${amtFormatted}) پارەی قەرزکراو گەڕێنرایەوە بۆ کۆمپانیا.*`,
    '',
    `👤 ناوی هاوبەش: ${partnerName}`,
    '',
    `🏦 پارە گەڕێنراوەتە حسابی: ${companyAccount}`,
    '',
    `💰 بڕی گەڕێندراوە: ${amtFormatted}`,
    '',
    `📉 قەرزی پێشوو: ${formatNumber(previousDebt, currency)} ${currency}`,
    '',
    `💳 قەرزی ماوە: ${formatNumber(remainingDebt, currency)} ${currency}`,
    '',
    `📊 باڵانسی پێشووی حساب: ${formatNumber(previousBalance, accountCurrency)} ${accountCurrency}`,
    '',
    `💳 باڵانسی نوێی حساب: ${formatNumber(newBalance, accountCurrency)} ${accountCurrency}`,
    '',
    '📝 *تێبینی:*',
    formatNote(memo),
    '',
    `📅 بەروار: ${date}`,
    '',
    `🕒 کات: ${time}`,
    '',
    `👨‍💻 تۆمارکراوە لەلایەن: ${performedBy}`,
    '',
    '━━━━━━━━━━━━',
    'Order Center ERP'
  ].join('\n');
}

// MESSAGE D — LOAN UPDATED / DELETED / REPAYMENT REVERSED (Secondary lifecycle)
function buildMessageD({
  loanId,
  loanAction,
  partyName,
  amount,
  remainingLoan,
  currency,
  accountName,
  previousBalance,
  newBalance,
  transactionNote,
  performedBy,
  date,
  time
}) {
  const lines = [
    '💳 Order Center ERP',
    '',
    '📢 نوێکردنەوەی قەرز',
    '',
    `🆔 ژمارەی قەرز: ${loanId}`,
    '',
    `📋 جۆری جوڵە: ${loanAction}`,
    '',
    `👤 پەیوەندیدار: ${partyName}`,
    '',
    `💵 بڕی پارە: ${formatNumber(amount, currency)} ${currency}`,
    '',
    `💰 قەرزی ماوە: ${formatNumber(remainingLoan, currency)} ${currency}`
  ];
  if (accountName) {
    lines.push('', `🏦 حساب: ${accountName}`);
  }
  if (previousBalance !== undefined && newBalance !== undefined) {
    lines.push('', `💳 باڵانسی پێشوو: ${previousBalance}`, '', `💳 باڵانسی نوێ: ${newBalance}`);
  }
  lines.push(
    '',
    '📝 تێبینی:',
    formatNote(transactionNote),
    '',
    `👤 تۆمارکراوە لەلایەن: ${performedBy}`,
    '',
    `📅 بەروار: ${date}`,
    '',
    `🕒 کات: ${time}`,
    '',
    'Order Center ERP'
  );
  return lines.join('\n');
}

// MESSAGE E — TRANSACTION REVERSED OR DELETED
function buildMessageE({
  transactionId,
  transactionType,
  amount,
  currency,
  accountName,
  sourceAccount,
  destinationAccount,
  previousBalance,
  newBalance,
  associatedPartner,
  referenceNumber,
  transactionNote,
  performedBy,
  date,
  time
}) {
  const lines = [
    '⚠️ *Order Center ERP*',
    '',
    '📢 *مامەڵەیەکی دارایی هەڵوەشێندرایەوە یان سڕایەوە.*',
    '',
    `🆔 ژمارەی مامەڵە: ${transactionId}`,
    '',
    `📋 جۆری مامەڵە: ${transactionType}`,
    '',
    `💵 بڕی پارە: ${formatNumber(amount, currency)} ${currency}`,
    '',
    `🏦 حسابی پەیوەندیدار: ${accountName}`
  ];
  if (sourceAccount && destinationAccount) {
    lines.push('', `📤 لە حسابی: ${sourceAccount}`, '', `📥 بۆ حسابی: ${destinationAccount}`);
  }
  if (previousBalance !== undefined && newBalance !== undefined) {
    lines.push('', `📊 باڵانسی پێشوو: ${previousBalance}`, '', `💳 باڵانسی نوێ: ${newBalance}`);
  }
  const partnerClean = cleanOptionalPartner(associatedPartner);
  if (partnerClean) {
    lines.push('', `👤 هاوبەشی پەیوەندیدار: ${partnerClean}`);
  }
  const refClean = cleanOptionalRef(referenceNumber);
  if (refClean) {
    lines.push('', `🧾 ژمارەی مەرجەع: ${refClean}`);
  }
  lines.push(
    '',
    '📝 *هۆکار / تێبینی:*',
    formatNote(transactionNote),
    '',
    `👨‍💻 ئەنجامدراوە لەلایەن: ${performedBy}`,
    '',
    `📅 بەروار: ${date}`,
    '',
    `🕒 کات: ${time}`,
    '',
    '━━━━━━━━━━━━',
    'Order Center ERP'
  );
  return lines.join('\n');
}

// ==========================================
// INITIALIZE SERVICE WITH EXISTING SQLITE DB
// ==========================================
function createWhatsAppService(erpDb, options = {}) {
  const sqlite = erpDb.db;
  let httpFetch = options.fetchImpl || global.fetch;

  // Create WhatsApp-only tables (zero modifications to existing accounting tables)
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      provider TEXT NOT NULL DEFAULT 'whatsapp_qr',
      sender_phone TEXT NOT NULL DEFAULT '${DEFAULT_SENDER_PHONE}',
      sender_phone_e164 TEXT NOT NULL DEFAULT '${DEFAULT_SENDER_E164}',
      phone_number_id TEXT DEFAULT '',
      waba_id TEXT DEFAULT '',
      access_token_enc TEXT DEFAULT '',
      api_version TEXT NOT NULL DEFAULT '${DEFAULT_API_VERSION}',
      delivery_mode TEXT NOT NULL DEFAULT 'text',
      template_name TEXT DEFAULT '',
      template_lang TEXT DEFAULT 'en',
      connected INTEGER NOT NULL DEFAULT 0,
      verified_name TEXT DEFAULT '',
      verified_display_phone TEXT DEFAULT '',
      last_verified_at TEXT DEFAULT '',
      last_error TEXT DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS whatsapp_recipient_prefs (
      user_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      whatsapp_number TEXT DEFAULT '',
      categories TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS whatsapp_notifications (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      event_type TEXT NOT NULL,
      category TEXT NOT NULL,
      message_type TEXT NOT NULL,
      transaction_ref TEXT DEFAULT '',
      recipient_user_id TEXT NOT NULL,
      recipient_name TEXT NOT NULL,
      recipient_role TEXT NOT NULL,
      recipient_phone TEXT NOT NULL,
      message_body TEXT NOT NULL,
      payload_json TEXT DEFAULT '{}',
      delivery_status TEXT NOT NULL DEFAULT 'pending',
      provider_message_id TEXT DEFAULT '',
      error_details TEXT DEFAULT '',
      retry_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      sent_at TEXT DEFAULT '',
      performed_by TEXT DEFAULT '',
      UNIQUE(idempotency_key, recipient_user_id)
    );

    CREATE TABLE IF NOT EXISTS whatsapp_auth_state (
      key TEXT PRIMARY KEY,
      value_enc TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_wa_notif_created ON whatsapp_notifications(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_wa_notif_status ON whatsapp_notifications(delivery_status);
    CREATE INDEX IF NOT EXISTS idx_wa_notif_event ON whatsapp_notifications(event_id);
  `);

  // Default independent switches for automated loan & repayment WhatsApp notifications (all ON by default)
const DEFAULT_LOAN_NOTIF_PREFS = Object.freeze({
  newLoan: true,
  partialRepayment: true,
  fullRepayment: true,
  loanEdit: true,
  loanDelete: true,
  repaymentEdit: true,
  repaymentDelete: true
});

function normalizeLoanNotifPrefs(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (_) { obj = {}; }
  }
  if (!obj || typeof obj !== 'object') obj = {};
  const out = {};
  for (const key of Object.keys(DEFAULT_LOAN_NOTIF_PREFS)) {
    out[key] = obj[key] === undefined ? DEFAULT_LOAN_NOTIF_PREFS[key] : Boolean(obj[key]);
  }
  return out;
}

function formatLoanMoney(amount, currency = 'IQD', exchangeRate = null) {
  const curr = currency === 'USD' ? 'USD' : 'IQD';
  const num = Number(amount) || 0;
  if (curr === 'USD') {
    const absFormatted = Math.abs(num).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const signed = num < 0 ? `-$${absFormatted}` : `$${absFormatted}`;
    return exchangeRate && Number(exchangeRate) > 0
      ? `${signed} USD (1 USD = ${formatNumber(exchangeRate, 'IQD')} IQD)`
      : `${signed} USD`;
  }
  return `${formatNumber(num, 'IQD')} IQD`;
}

function formatLoanMoneyShort(amount, currency = 'IQD') {
  const curr = currency === 'USD' ? 'USD' : 'IQD';
  const num = Number(amount) || 0;
  if (curr === 'USD') {
    const absFormatted = Math.abs(num).toLocaleString('en-US', {
      minimumFractionDigits: Math.abs(num - Math.round(num)) > 0.004 ? 2 : 0,
      maximumFractionDigits: 2
    });
    return num < 0 ? `-$${absFormatted}` : `$${absFormatted}`;
  }
  return `${formatNumber(num, 'IQD')} IQD`;
}

function computeLoanRepaymentProgress(loan, committedRepayments = []) {
  const curr = loan.currency === 'USD' ? 'USD' : 'IQD';
  const roundAmt = (v) => curr === 'USD' ? Math.round((Number(v) || 0) * 100) / 100 : Math.round(Number(v) || 0);
  const original = Math.max(0, roundAmt(loan.amount));
  const remaining = Math.max(0, roundAmt(loan.remainingAmount));
  const sumReps = Array.isArray(committedRepayments)
    ? committedRepayments.reduce((s, r) => s + (Number(r.amount) > 0 ? Number(r.amount) : 0), 0)
    : 0;
  const totalRepaid = committedRepayments && committedRepayments.length > 0
    ? roundAmt(Math.min(original, sumReps))
    : roundAmt(Math.max(0, original - remaining));
  const rawPct = original > 0 ? (totalRepaid / original) * 100 : (remaining <= 0.005 ? 100 : 0);
  const progressPct = Math.max(0, Math.min(100, Math.round(rawPct * 10) / 10));
  const isFullyRepaid = loan.status === 'paid' || remaining <= 0.005;
  return { original, remaining, totalRepaid, progressPct, isFullyRepaid, currency: curr };
}

function diffRecordFields(oldRec = {}, newRec = {}, fieldDefs = []) {
  const changes = [];
  for (const def of fieldDefs) {
    const oldVal = oldRec ? oldRec[def.key] : undefined;
    const newVal = newRec ? newRec[def.key] : undefined;
    const oldNorm = def.norm ? def.norm(oldVal) : String(oldVal ?? '').trim();
    const newNorm = def.norm ? def.norm(newVal) : String(newVal ?? '').trim();
    if (oldNorm !== newNorm) {
      changes.push({
        label: def.label,
        prev: def.fmt ? def.fmt(oldVal, oldRec) : (oldNorm || '—'),
        next: def.fmt ? def.fmt(newVal, newRec) : (newNorm || '—')
      });
    }
  }
  return changes;
}

function buildNewLoanAlertMessage({ loan, partnerName, performedBy, date, time }) {
  const curr = loan.currency === 'USD' ? 'USD' : 'IQD';
  const isBorrowed = loan.direction !== 'given';
  const header = isBorrowed ? '💰 *Order Center — New Loan*' : '📤 *Order Center — New Loan Given*';
  const amtLabel = isBorrowed ? 'Borrowed Amount' : 'Loan Amount';
  const partyLabel = isBorrowed ? 'Lender' : 'Borrower / Partner';
  const lines = [
    header,
    '',
    `Loan ID: ${loan.id}`,
    `${partyLabel}: ${partnerName}`,
    `${amtLabel}: ${formatLoanMoneyShort(loan.amount, curr)}`,
    `Currency: ${curr}`
  ];
  if (curr === 'USD' && Number(loan.exchangeRate) > 0) {
    lines.push(`Exchange Rate: 1 USD = ${formatNumber(loan.exchangeRate, 'IQD')} IQD`);
  }
  lines.push(`Outstanding Balance: ${formatLoanMoneyShort(loan.remainingAmount, curr)}`);
  lines.push(`Date: ${date} ${time}`);
  lines.push(`Recorded by: ${performedBy || 'Admin'}`);
  if (loan.notes && String(loan.notes).trim()) {
    lines.push(`Notes: ${String(loan.notes).trim()}`);
  }
  return lines.join('\n');
}

function buildPartialRepaymentAlertMessage({ loan, repayment, partnerName, previousOutstanding, progress, performedBy, date, time }) {
  const curr = loan.currency === 'USD' ? 'USD' : 'IQD';
  const isBorrowed = loan.direction !== 'given';
  const partyLabel = isBorrowed ? 'Lender' : 'Borrower / Partner';
  const lines = [
    '💵 *Order Center — Partial Loan Repayment*',
    '',
    `Loan ID: ${loan.id}`,
    `Repayment ID: ${repayment.id}`,
    `${partyLabel}: ${partnerName}`,
    '',
    `Original Loan: ${formatLoanMoneyShort(progress.original, curr)}`,
    `Previous Outstanding: ${formatLoanMoneyShort(previousOutstanding, curr)}`,
    `Current Repayment: ${formatLoanMoneyShort(repayment.amount, curr)}`,
    `Total Repaid: ${formatLoanMoneyShort(progress.totalRepaid, curr)}`,
    `Remaining Balance: ${formatLoanMoneyShort(progress.remaining, curr)}`,
    `Repayment Progress: ${progress.progressPct}%`,
    `Currency: ${curr}`
  ];
  if (curr === 'USD' && Number(repayment.exchangeRate || loan.exchangeRate) > 0) {
    lines.push(`Exchange Rate: 1 USD = ${formatNumber(repayment.exchangeRate || loan.exchangeRate, 'IQD')} IQD`);
  }
  lines.push('');
  lines.push(`Date: ${date} ${time}`);
  lines.push(`Recorded by: ${performedBy || 'Admin'}`);
  const note = (repayment.notes && String(repayment.notes).trim()) || '';
  if (note) {
    lines.push(`Notes: ${note}`);
  }
  return lines.join('\n');
}

function buildFullRepaymentAlertMessage({ loan, repayment, partnerName, progress, performedBy, date, time }) {
  const curr = loan.currency === 'USD' ? 'USD' : 'IQD';
  const isBorrowed = loan.direction !== 'given';
  const partyLabel = isBorrowed ? 'Lender' : 'Borrower / Partner';
  const lines = [
    '✅ *Order Center — Loan Fully Repaid*',
    '',
    `Loan ID: ${loan.id}`,
    `Repayment ID: ${repayment.id}`,
    `${partyLabel}: ${partnerName}`,
    '',
    `Original Loan: ${formatLoanMoneyShort(progress.original, curr)}`,
    `Final Repayment: ${formatLoanMoneyShort(repayment.amount, curr)}`,
    `Total Repaid: ${formatLoanMoneyShort(progress.totalRepaid, curr)}`,
    `Remaining Balance: ${formatLoanMoneyShort(0, curr)}`,
    `Repayment Progress: 100%`,
    `Currency: ${curr}`
  ];
  if (curr === 'USD' && Number(repayment.exchangeRate || loan.exchangeRate) > 0) {
    lines.push(`Exchange Rate: 1 USD = ${formatNumber(repayment.exchangeRate || loan.exchangeRate, 'IQD')} IQD`);
  }
  lines.push('');
  lines.push('Status: Fully Repaid');
  lines.push('');
  lines.push(`Settlement Date: ${date} ${time}`);
  lines.push(`Recorded by: ${performedBy || 'Admin'}`);
  const note = (repayment.notes && String(repayment.notes).trim()) || '';
  if (note) {
    lines.push(`Notes: ${note}`);
  }
  return lines.join('\n');
}

function buildLoanModifiedAlertMessage({ refId, title, partnerName, changes, updatedOutstanding, currency, performedBy, date, time }) {
  const lines = [
    `✏️ *Order Center — ${title}*`,
    '',
    `Reference ID: ${refId}`,
    `Lender / Partner: ${partnerName}`,
    '',
    '*Changed Fields:*'
  ];
  for (const c of changes) {
    lines.push(`• ${c.label}: ${c.prev} → ${c.next}`);
  }
  lines.push('');
  lines.push(`Updated Outstanding Balance: ${formatLoanMoneyShort(updatedOutstanding, currency)}`);
  lines.push(`Modified by: ${performedBy || 'Admin'}`);
  lines.push(`Date: ${date} ${time}`);
  return lines.join('\n');
}

function buildLoanDeletedAlertMessage({ refId, txTypeLabel, deletedAmount, currency, exchangeRate, partnerName, resultingOutstanding, performedBy, date, time }) {
  const curr = currency === 'USD' ? 'USD' : 'IQD';
  const lines = [
    `🗑️ *Order Center — ${txTypeLabel} Deleted*`,
    '',
    `Deleted Reference ID: ${refId}`,
    `Transaction Type: ${txTypeLabel}`,
    `Deleted Amount: ${formatLoanMoney(deletedAmount, curr, curr === 'USD' ? exchangeRate : null)}`,
    `Lender / Partner: ${partnerName}`,
    `Resulting Outstanding Balance: ${formatLoanMoneyShort(resultingOutstanding, curr)}`,
    `Deleted by: ${performedBy || 'Admin'}`,
    `Date: ${date} ${time}`
  ];
  return lines.join('\n');
}

// Safe idempotent column migrations (preserves all existing config, recipients, and notification history)
  try { sqlite.exec("ALTER TABLE whatsapp_config ADD COLUMN manual_disconnect INTEGER NOT NULL DEFAULT 0"); } catch (_) {}
  try { sqlite.exec("ALTER TABLE whatsapp_config ADD COLUMN connection_status TEXT NOT NULL DEFAULT 'disconnected'"); } catch (_) {}
  try { sqlite.exec("ALTER TABLE whatsapp_config ADD COLUMN last_connected_at TEXT DEFAULT ''"); } catch (_) {}
  try { sqlite.exec("ALTER TABLE whatsapp_config ADD COLUMN last_disconnected_at TEXT DEFAULT ''"); } catch (_) {}
  try { sqlite.exec("ALTER TABLE whatsapp_config ADD COLUMN last_health_check_at TEXT DEFAULT ''"); } catch (_) {}
  try { sqlite.exec("ALTER TABLE whatsapp_config ADD COLUMN reconnect_attempts INTEGER NOT NULL DEFAULT 0"); } catch (_) {}
  try { sqlite.exec("ALTER TABLE whatsapp_notifications ADD COLUMN next_retry_at TEXT DEFAULT ''"); } catch (_) {}
  try { sqlite.exec("ALTER TABLE whatsapp_notifications ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 5"); } catch (_) {}
  try { sqlite.exec("ALTER TABLE whatsapp_notifications ADD COLUMN updated_at TEXT DEFAULT ''"); } catch (_) {}
  try { sqlite.exec("ALTER TABLE whatsapp_config ADD COLUMN loan_notif_prefs TEXT DEFAULT ''"); } catch (_) {}

  // Seed default single config row (disconnected until verified with provider)
  const existingCfg = sqlite.prepare('SELECT id, provider, phone_number_id, access_token_enc FROM whatsapp_config WHERE id = 1').get();
  if (!existingCfg) {
    sqlite.prepare(`
      INSERT INTO whatsapp_config (
        id, provider, sender_phone, sender_phone_e164, phone_number_id, waba_id,
        access_token_enc, api_version, delivery_mode, template_name, template_lang,
        connected, verified_name, verified_display_phone, last_verified_at, last_error, updated_at
      ) VALUES (1, 'whatsapp_qr', ?, ?, '', '', '', ?, 'text', '', 'en', 0, '', '', '', '', ?)
    `).run(DEFAULT_SENDER_PHONE, DEFAULT_SENDER_E164, DEFAULT_API_VERSION, new Date().toISOString());
  } else if (existingCfg.provider === 'meta_cloud_api' && !existingCfg.phone_number_id && !existingCfg.access_token_enc) {
    // Migrate unconfigured initial row to QR Linked Device mode (default 07511946651)
    sqlite.prepare("UPDATE whatsapp_config SET provider = 'whatsapp_qr', connected = 0 WHERE id = 1").run();
  }

  // ==========================================
  // PERSISTENT ENCRYPTED SQLITE AUTH & 24/7 CONNECTION MANAGER (BAILEYS)
  // ==========================================
  const legacySessionDir = options.sessionDir || path.join(dataDir, 'whatsapp_session');
  let baileysLoader = options.baileysLoader || (() => import('@whiskeysockets/baileys'));
  const healthIntervalMs = Number(options.healthIntervalMs) || 30000;
  const queueIntervalMs = Number(options.queueIntervalMs) || 15000;
  const reconnectBaseMs = Number(options.reconnectBaseMs) || 2000;
  const reconnectMaxMs = Number(options.reconnectMaxMs) || 60000;

  let activeSock = null;
  let socketGeneration = 0;
  let connectInFlight = null;
  let reconnectTimer = null;
  let healthTimer = null;
  let queueTimer = null;
  let queueProcessing = false;
  let isShuttingDown = false;
  let reconnectAttempts = 0;
  let consecutiveBadSession = 0;
  let lastSocketActivityAt = 0;

  let qrState = {
    status: 'disconnected', // 'disconnected' | 'connecting' | 'reconnecting' | 'qr_ready' | 'connected' | 'auth_required'
    qrDataUrl: '',
    qrUpdatedAt: '',
    pairingCode: '',
    linkedPhone: '',
    linkedName: '',
    error: ''
  };

  function isManualDisconnected() {
    const row = sqlite.prepare('SELECT manual_disconnect FROM whatsapp_config WHERE id = 1').get();
    return Boolean(row && Number(row.manual_disconnect) === 1);
  }

  function setManualDisconnectFlag(flag) {
    sqlite.prepare('UPDATE whatsapp_config SET manual_disconnect = ?, updated_at = ? WHERE id = 1')
      .run(flag ? 1 : 0, new Date().toISOString());
  }

  function updateConfigStatusFields({
    connected,
    connectionStatus,
    verifiedName,
    verifiedDisplayPhone,
    lastConnectedAt,
    lastDisconnectedAt,
    lastHealthCheckAt,
    lastVerifiedAt,
    lastError,
    reconnectCount
  } = {}) {
    const sets = ['updated_at = ?'];
    const params = [new Date().toISOString()];
    if (connected !== undefined) { sets.push('connected = ?'); params.push(connected ? 1 : 0); }
    if (connectionStatus !== undefined) { sets.push('connection_status = ?'); params.push(String(connectionStatus)); }
    if (verifiedName !== undefined) { sets.push('verified_name = ?'); params.push(String(verifiedName)); }
    if (verifiedDisplayPhone !== undefined) { sets.push('verified_display_phone = ?'); params.push(String(verifiedDisplayPhone)); }
    if (lastConnectedAt !== undefined) { sets.push('last_connected_at = ?'); params.push(String(lastConnectedAt)); }
    if (lastDisconnectedAt !== undefined) { sets.push('last_disconnected_at = ?'); params.push(String(lastDisconnectedAt)); }
    if (lastHealthCheckAt !== undefined) { sets.push('last_health_check_at = ?'); params.push(String(lastHealthCheckAt)); }
    if (lastVerifiedAt !== undefined) { sets.push('last_verified_at = ?'); params.push(String(lastVerifiedAt)); }
    if (lastError !== undefined) { sets.push('last_error = ?'); params.push(String(lastError)); }
    if (reconnectCount !== undefined) { sets.push('reconnect_attempts = ?'); params.push(Number(reconnectCount) || 0); }
    sqlite.prepare(`UPDATE whatsapp_config SET ${sets.join(', ')} WHERE id = 1`).run(...params);
  }

  function hasSavedEncryptedSession() {
    const row = sqlite.prepare("SELECT key FROM whatsapp_auth_state WHERE key = 'creds'").get();
    return Boolean(row);
  }

  function hasSavedQrSession() {
    return hasSavedEncryptedSession() || fs.existsSync(path.join(legacySessionDir, 'creds.json'));
  }

  function clearSavedQrSession() {
    try {
      sqlite.prepare('DELETE FROM whatsapp_auth_state').run();
    } catch (e) {
      console.warn('[WhatsApp] Could not clear encrypted auth state:', e.message);
    }
    try {
      if (fs.existsSync(legacySessionDir)) {
        fs.rmSync(legacySessionDir, { recursive: true, force: true });
      }
    } catch (e) {
      console.warn('[WhatsApp] Could not clean legacy session dir:', e.message);
    }
  }

  // Seamless one-time migration from legacy plaintext multi-file session -> AES-256-GCM encrypted SQLite auth state
  function migrateLegacyFileSessionIfPresent() {
    if (hasSavedEncryptedSession()) return true;
    const legacyCredsPath = path.join(legacySessionDir, 'creds.json');
    if (!fs.existsSync(legacyCredsPath)) {
      // Clean up orphaned legacy files left behind without creds.json (fixes stale 3,000+ file clutter)
      if (fs.existsSync(legacySessionDir)) {
        try {
          fs.rmSync(legacySessionDir, { recursive: true, force: true });
          console.log('[WhatsApp] Cleaned up orphaned legacy session directory (missing creds.json).');
        } catch (_) {}
      }
      return false;
    }

    try {
      const files = fs.readdirSync(legacySessionDir);
      const now = new Date().toISOString();
      const upsert = sqlite.prepare(`
        INSERT INTO whatsapp_auth_state (key, value_enc, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at
      `);
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        for (const f of files) {
          if (!f.endsWith('.json')) continue;
          const full = path.join(legacySessionDir, f);
          const raw = fs.readFileSync(full, 'utf8');
          const keyName = f === 'creds.json' ? 'creds' : `key:${f.slice(0, -5)}`;
          upsert.run(keyName, encryptSecret(raw), now);
        }
        sqlite.exec('COMMIT');
      } catch (innerErr) {
        try { sqlite.exec('ROLLBACK'); } catch (_) {}
        throw innerErr;
      }
      try { fs.rmSync(legacySessionDir, { recursive: true, force: true }); } catch (_) {}
      console.log('[WhatsApp] Migrated legacy session into encrypted SQLite auth store.');
      return true;
    } catch (err) {
      console.warn('[WhatsApp] Legacy session migration warning:', err.message);
      return false;
    }
  }

  // Encrypted, atomic SQLite auth state adapter for Baileys v7
  function useEncryptedSqliteAuthState(baileys) {
    const { BufferJSON, initAuthCreds, proto } = baileys;
    const getStmt = sqlite.prepare('SELECT value_enc FROM whatsapp_auth_state WHERE key = ?');
    const upsertStmt = sqlite.prepare(`
      INSERT INTO whatsapp_auth_state (key, value_enc, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at
    `);
    const deleteStmt = sqlite.prepare('DELETE FROM whatsapp_auth_state WHERE key = ?');

    const readEncrypted = (key) => {
      const row = getStmt.get(key);
      if (!row || !row.value_enc) return null;
      const plain = decryptSecret(row.value_enc);
      if (!plain) return null;
      try {
        return JSON.parse(plain, BufferJSON.reviver);
      } catch (_) {
        return null;
      }
    };

    const writeEncrypted = (key, data) => {
      const jsonStr = JSON.stringify(data, BufferJSON.replacer);
      upsertStmt.run(key, encryptSecret(jsonStr), new Date().toISOString());
    };

    let creds = readEncrypted('creds');
    if (!creds) {
      creds = initAuthCreds();
    }

    return {
      state: {
        creds,
        keys: {
          get: async (type, ids) => {
            const out = {};
            for (const id of ids) {
              let value = readEncrypted(`key:${type}-${id}`);
              if (type === 'app-state-sync-key' && value && proto && proto.Message && proto.Message.AppStateSyncKeyData) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              out[id] = value;
            }
            return out;
          },
          set: async (data) => {
            const now = new Date().toISOString();
            sqlite.exec('BEGIN IMMEDIATE');
            try {
              for (const category of Object.keys(data || {})) {
                const entries = data[category] || {};
                for (const id of Object.keys(entries)) {
                  const value = entries[id];
                  const dbKey = `key:${category}-${id}`;
                  if (value === null || value === undefined) {
                    deleteStmt.run(dbKey);
                  } else {
                    const jsonStr = JSON.stringify(value, BufferJSON.replacer);
                    upsertStmt.run(dbKey, encryptSecret(jsonStr), now);
                  }
                }
              }
              sqlite.exec('COMMIT');
            } catch (err) {
              try { sqlite.exec('ROLLBACK'); } catch (_) {}
              throw err;
            }
          }
        }
      },
      saveCreds: async () => {
        writeEncrypted('creds', creds);
      }
    };
  }

  function extractJidPhone(jid) {
    if (!jid) return '';
    const digits = String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
    return digits ? `+${digits}` : '';
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function stopActiveSocket() {
    clearReconnectTimer();
    socketGeneration++;
    if (activeSock) {
      const s = activeSock;
      activeSock = null;
      try { s.ev.removeAllListeners(); } catch (_) {}
      try { s.ws?.close?.(); } catch (_) {}
      try { s.end?.(undefined); } catch (_) {}
    }
  }

  function computeBackoffDelayMs(attempt, { fast = false } = {}) {
    if (fast) return Math.min(1500, reconnectBaseMs);
    const exp = Math.min(reconnectMaxMs, reconnectBaseMs * Math.pow(2, Math.max(0, attempt - 1)));
    // Add +/- 25% jitter to prevent thundering-herd retries
    const jitterFactor = 0.75 + (Math.random() * 0.5);
    return Math.round(exp * jitterFactor);
  }

  function scheduleReconnect({ reason = '', fast = false } = {}) {
    if (isShuttingDown || isManualDisconnected()) return;
    if (!hasSavedEncryptedSession()) return;
    clearReconnectTimer();
    reconnectAttempts += 1;
    const delayMs = computeBackoffDelayMs(reconnectAttempts, { fast });
    const statusMsg = reason || `Temporary disconnection — reconnecting automatically (attempt #${reconnectAttempts})...`;
    qrState = {
      ...qrState,
      status: 'reconnecting',
      qrDataUrl: '',
      pairingCode: '',
      error: statusMsg
    };
    updateConfigStatusFields({
      connected: false,
      connectionStatus: 'reconnecting',
      lastError: statusMsg,
      reconnectCount: reconnectAttempts
    });
    console.log(`[WhatsApp] Scheduling automatic reconnect #${reconnectAttempts} in ${delayMs}ms (${reason || 'transient disconnect'})`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (isShuttingDown || isManualDisconnected()) return;
      startQrConnection({ isAutoReconnect: true }).catch((e) => {
        console.warn('[WhatsApp Auto-Reconnect Error]:', e.message);
        scheduleReconnect({ reason: `Reconnect attempt failed: ${e.message}` });
      });
    }, delayMs);
  }

  function isSocketHealthy() {
    if (!activeSock || qrState.status !== 'connected') return false;
    const ws = activeSock.ws;
    if (ws && typeof ws.readyState === 'number' && ws.readyState !== 1) {
      return false;
    }
    return Boolean(activeSock.user);
  }

  async function startQrConnection({ usePairingPhone = '', resetSession = false, isAutoReconnect = false } = {}) {
    if (isShuttingDown) {
      return { ok: false, error: 'Server is shutting down.', config: getPublicConfig() };
    }
    // Single-flight guard: prevent duplicate concurrent client instances!
    if (connectInFlight) {
      if (!resetSession && !usePairingPhone) {
        return connectInFlight;
      }
      try { await connectInFlight; } catch (_) {}
    }

    const run = (async () => {
      // Explicit administrator connect clears persisted manual_disconnect flag
      if (!isAutoReconnect) {
        setManualDisconnectFlag(false);
        reconnectAttempts = 0;
        consecutiveBadSession = 0;
      } else if (isManualDisconnected()) {
        return { ok: false, error: 'WhatsApp is manually disconnected by administrator.', config: getPublicConfig() };
      }

      migrateLegacyFileSessionIfPresent();
      stopActiveSocket();

      if (resetSession) {
        clearSavedQrSession();
      }

      const myGen = ++socketGeneration;
      const hasExistingCreds = hasSavedEncryptedSession();
      const initialStatus = isAutoReconnect || hasExistingCreds ? 'reconnecting' : 'connecting';

      updateConfigStatusFields({
        connected: false,
        connectionStatus: initialStatus,
        lastError: isAutoReconnect ? (qrState.error || '') : '',
        reconnectCount: reconnectAttempts
      });
      sqlite.prepare("UPDATE whatsapp_config SET provider = 'whatsapp_qr' WHERE id = 1").run();

      qrState = {
        status: initialStatus,
        qrDataUrl: '',
        qrUpdatedAt: '',
        pairingCode: '',
        linkedPhone: '',
        linkedName: '',
        error: isAutoReconnect ? (qrState.error || '') : ''
      };

      try {
        const baileys = await baileysLoader();
        const makeWASocket = baileys.makeWASocket || baileys.default;
        const { DisconnectReason = {} } = baileys;
        const { state, saveCreds } = useEncryptedSqliteAuthState(baileys);

        let version;
        if (typeof baileys.fetchLatestBaileysVersion === 'function') {
          try {
            const latest = await Promise.race([
              baileys.fetchLatestBaileysVersion(),
              new Promise((_, rej) => setTimeout(() => rej(new Error('version fetch timeout')), 6000))
            ]);
            if (latest && latest.version) version = latest.version;
          } catch (_) {
            // Fall back to Baileys' bundled WA Web version when version endpoint is unreachable
          }
        }

        if (myGen !== socketGeneration || isShuttingDown || isManualDisconnected()) {
          return { ok: false, error: 'Connection superseded.', config: getPublicConfig() };
        }

        const sock = makeWASocket({
          ...(version ? { version } : {}),
          auth: state,
          logger: pino({ level: 'silent' }),
          browser: ['Order Center ERP', 'Chrome', '1.0.0'],
          syncFullHistory: false,
          markOnlineOnConnect: false,
          keepAliveIntervalMs: 25000,
          retryRequestDelayMs: 2000,
          connectTimeoutMs: 30000,
          defaultQueryTimeoutMs: 30000
        });

        activeSock = sock;
        lastSocketActivityAt = Date.now();

        sock.ev.on('creds.update', async () => {
          lastSocketActivityAt = Date.now();
          try {
            await saveCreds();
          } catch (err) {
            console.error('[WhatsApp] Failed to persist encrypted creds:', err.message);
          }
        });

        // Listen for real WhatsApp delivery receipts (DELIVERY_ACK = 3, READ = 4)
        sock.ev.on('messages.update', (updates) => {
          lastSocketActivityAt = Date.now();
          if (!Array.isArray(updates)) return;
          for (const u of updates) {
            const msgId = u && u.key && u.key.id;
            const st = u && u.update && u.update.status;
            if (msgId && typeof st === 'number' && st >= 3) {
              markProviderDelivered(msgId);
            }
          }
        });

        // Optional 8-digit pairing code mode (WhatsApp -> Linked Devices -> Link with phone number)
        if (usePairingPhone && !state.creds.registered) {
          const digits = toMetaPhoneDigits(usePairingPhone);
          if (digits) {
            setTimeout(async () => {
              if (myGen !== socketGeneration || activeSock !== sock || qrState.status === 'connected') return;
              try {
                const code = await sock.requestPairingCode(digits);
                const formatted = String(code || '').replace(/[^A-Z0-9]/gi, '').replace(/^(.{4})(.{4})$/, '$1-$2');
                qrState = { ...qrState, status: 'qr_ready', pairingCode: formatted, error: '' };
              } catch (err) {
                qrState = { ...qrState, error: `Could not request pairing code: ${err.message}` };
              }
            }, 2500);
          }
        }

        sock.ev.on('connection.update', async (update) => {
          if (myGen !== socketGeneration || activeSock !== sock) return;
          lastSocketActivityAt = Date.now();
          const { connection, lastDisconnect, qr } = update || {};

          if (qr) {
            try {
              const dataUrl = await QRCode.toDataURL(qr, {
                width: 280,
                margin: 2,
                color: { dark: '#111827', light: '#FFFFFF' }
              });
              qrState = {
                ...qrState,
                status: 'qr_ready',
                qrDataUrl: dataUrl,
                qrUpdatedAt: new Date().toISOString(),
                error: ''
              };
              updateConfigStatusFields({ connected: false, connectionStatus: 'auth_required' });
            } catch (err) {
              qrState = { ...qrState, error: `QR render error: ${err.message}` };
            }
          }

          if (connection === 'open') {
            reconnectAttempts = 0;
            consecutiveBadSession = 0;
            clearReconnectTimer();
            try { await saveCreds(); } catch (_) {}

            const linkedPhone = extractJidPhone(sock.user && sock.user.id);
            const linkedName = (sock.user && sock.user.name) || 'WhatsApp Linked Device';
            const ts = new Date().toISOString();
            qrState = {
              status: 'connected',
              qrDataUrl: '',
              qrUpdatedAt: '',
              pairingCode: '',
              linkedPhone,
              linkedName,
              error: ''
            };
            updateConfigStatusFields({
              connected: true,
              connectionStatus: 'connected',
              verifiedName: linkedName,
              verifiedDisplayPhone: linkedPhone,
              lastVerifiedAt: ts,
              lastConnectedAt: ts,
              lastHealthCheckAt: ts,
              lastError: '',
              reconnectCount: 0
            });
            console.log(`[WhatsApp] Connected via Linked Device: ${linkedName} (${linkedPhone})`);

            // Automatically drain any pending financial notifications queued while disconnected!
            setTimeout(() => {
              processPendingQueue().catch(e => console.warn('[WhatsApp Queue Drain Error]:', e.message));
            }, 1500);
          }

          if (connection === 'close') {
            const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
              ? lastDisconnect.error.output.statusCode
              : (lastDisconnect && lastDisconnect.error && lastDisconnect.error.statusCode) || null;
            const errMsg = (lastDisconnect && lastDisconnect.error && lastDisconnect.error.message) || 'WhatsApp connection closed.';
            const nowTs = new Date().toISOString();

            const loggedOutCode = DisconnectReason.loggedOut || 401;
            const forbiddenCode = DisconnectReason.forbidden || 403;
            const multideviceCode = DisconnectReason.multideviceMismatch || 411;
            const badSessionCode = DisconnectReason.badSession || 500;
            const restartCode = DisconnectReason.restartRequired || 515;
            const timedOutCode = DisconnectReason.timedOut || 408;

            const isPermanentAuthRevoked =
              statusCode === loggedOutCode ||
              statusCode === forbiddenCode ||
              statusCode === multideviceCode;

            const isBadSession = statusCode === badSessionCode;
            if (isBadSession) {
              consecutiveBadSession += 1;
            } else {
              consecutiveBadSession = 0;
            }

            const isFatalAuth = isPermanentAuthRevoked || (isBadSession && consecutiveBadSession >= 3);
            const isRestartRequired = statusCode === restartCode;
            const isQrTimedOut = (statusCode === timedOutCode || /QR refs attempts ended/i.test(errMsg)) && !state.creds.registered && !hasSavedEncryptedSession();

            activeSock = null;

            if (isShuttingDown || isManualDisconnected()) {
              clearReconnectTimer();
              qrState = {
                status: 'disconnected',
                qrDataUrl: '',
                qrUpdatedAt: '',
                pairingCode: '',
                linkedPhone: '',
                linkedName: '',
                error: ''
              };
              updateConfigStatusFields({
                connected: false,
                connectionStatus: 'disconnected',
                lastDisconnectedAt: nowTs,
                reconnectCount: 0
              });
              return;
            }

            if (isFatalAuth) {
              clearSavedQrSession();
              clearReconnectTimer();
              const authMsg = statusCode === loggedOutCode
                ? 'WhatsApp authentication was revoked or logged out from the linked mobile device. Scan a new QR code to reconnect.'
                : `WhatsApp session requires re-authentication (code ${statusCode || 'auth'}). Scan a new QR code to reconnect.`;
              qrState = {
                status: 'auth_required',
                qrDataUrl: '',
                qrUpdatedAt: '',
                pairingCode: '',
                linkedPhone: '',
                linkedName: '',
                error: authMsg
              };
              updateConfigStatusFields({
                connected: false,
                connectionStatus: 'auth_required',
                verifiedName: '',
                verifiedDisplayPhone: '',
                lastDisconnectedAt: nowTs,
                lastError: authMsg,
                reconnectCount: 0
              });
              console.warn(`[WhatsApp] Permanent auth failure (${statusCode}): ${authMsg}`);
              return;
            }

            if (isQrTimedOut) {
              clearReconnectTimer();
              const timeoutMsg = 'QR code expired before scanning. Click "Connect via QR Code" to generate a new QR code.';
              qrState = {
                status: 'disconnected',
                qrDataUrl: '',
                qrUpdatedAt: '',
                pairingCode: '',
                linkedPhone: '',
                linkedName: '',
                error: timeoutMsg
              };
              updateConfigStatusFields({
                connected: false,
                connectionStatus: 'disconnected',
                lastDisconnectedAt: nowTs,
                lastError: timeoutMsg
              });
              return;
            }

            // Recoverable disconnect (515 restartRequired, 408/428/440/503, network outage, idle timeout)
            if (isRestartRequired || state.creds.registered || hasSavedEncryptedSession()) {
              updateConfigStatusFields({ lastDisconnectedAt: nowTs });
              scheduleReconnect({
                reason: isRestartRequired ? 'Completing WhatsApp handshake...' : `Connection interrupted (${statusCode || errMsg}) — reconnecting automatically...`,
                fast: isRestartRequired
              });
            } else {
              clearReconnectTimer();
              qrState = {
                status: 'disconnected',
                qrDataUrl: '',
                qrUpdatedAt: '',
                pairingCode: '',
                linkedPhone: '',
                linkedName: '',
                error: errMsg
              };
              updateConfigStatusFields({
                connected: false,
                connectionStatus: 'disconnected',
                lastDisconnectedAt: nowTs,
                lastError: errMsg
              });
            }
          }
        });

        // For interactive QR calls, wait briefly (up to 4s) so QR or open status is ready in the HTTP response
        if (!isAutoReconnect) {
          const waitStart = Date.now();
          while (Date.now() - waitStart < 4000) {
            if (qrState.qrDataUrl || qrState.pairingCode || qrState.status === 'connected' || qrState.status === 'auth_required' || qrState.error) break;
            await new Promise(r => setTimeout(r, 200));
          }
        }

        return { ok: true, config: getPublicConfig() };
      } catch (err) {
        const msg = `Could not connect to WhatsApp: ${err.message}`;
        // CRITICAL FIX: if a valid saved session exists and admin did not manually disconnect,
        // keep auto-reconnecting with exponential backoff instead of dying permanently!
        if (!isShuttingDown && !isManualDisconnected() && hasSavedEncryptedSession()) {
          scheduleReconnect({ reason: msg });
        } else {
          qrState = { status: 'disconnected', qrDataUrl: '', qrUpdatedAt: '', pairingCode: '', linkedPhone: '', linkedName: '', error: msg };
          updateConfigStatusFields({ connected: false, connectionStatus: 'disconnected', lastError: msg });
        }
        return { ok: false, error: msg, config: getPublicConfig() };
      }
    })();

    connectInFlight = run;
    try {
      return await run;
    } finally {
      if (connectInFlight === run) connectInFlight = null;
    }
  }

  // Periodic backend connection health watchdog (independent of UI/browser/user login)
  function runHealthCheck() {
    if (isShuttingDown) return;
    const raw = getRawConfig();
    if ((raw.provider || 'whatsapp_qr') !== 'whatsapp_qr') return;

    const nowTs = new Date().toISOString();
    updateConfigStatusFields({ lastHealthCheckAt: nowTs });

    if (isManualDisconnected()) return;

    // Detect stale / dead WebSocket while state claims connected
    if (qrState.status === 'connected') {
      if (!isSocketHealthy()) {
        console.warn('[WhatsApp Health] Detected stale/closed WebSocket while marked connected — triggering recovery.');
        stopActiveSocket();
        updateConfigStatusFields({ connected: false, lastDisconnectedAt: nowTs });
        scheduleReconnect({ reason: 'Stale connection detected by health monitor — recovering...' });
        return;
      }
      // Keep pending queue drained whenever healthy
      processPendingQueue().catch(() => {});
      return;
    }

    // Self-heal if saved session exists, not manually disconnected, not auth_required, and no active reconnect timer/attempt
    if (hasSavedEncryptedSession() && qrState.status !== 'auth_required' && qrState.status !== 'qr_ready') {
      if (!connectInFlight && !reconnectTimer && !activeSock) {
        console.log('[WhatsApp Health] Saved session idle without active reconnect — initiating recovery.');
        scheduleReconnect({ reason: 'Health monitor restoring saved session...' });
      }
    }
  }

  function startBackgroundMonitors() {
    if (healthTimer) clearInterval(healthTimer);
    if (queueTimer) clearInterval(queueTimer);

    healthTimer = setInterval(() => {
      try { runHealthCheck(); } catch (e) { console.warn('[WhatsApp Health Error]:', e.message); }
    }, healthIntervalMs);
    if (healthTimer.unref) healthTimer.unref();

    queueTimer = setInterval(() => {
      processPendingQueue().catch(e => console.warn('[WhatsApp Queue Error]:', e.message));
    }, queueIntervalMs);
    if (queueTimer.unref) queueTimer.unref();
  }

  function shutdown() {
    isShuttingDown = true;
    clearReconnectTimer();
    if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
    if (queueTimer) { clearInterval(queueTimer); queueTimer = null; }
    // Gracefully close WebSocket WITHOUT logging out or wiping encrypted credentials
    stopActiveSocket();
  }

  // Boot initialization: migrate legacy plaintext session -> encrypted SQLite, restore saved session respecting manual_disconnect
  if (!options.skipAutoConnect) {
    migrateLegacyFileSessionIfPresent();
    startBackgroundMonitors();
    const bootCfg = sqlite.prepare('SELECT provider, manual_disconnect, verified_display_phone FROM whatsapp_config WHERE id = 1').get();
    if (bootCfg && (bootCfg.provider || 'whatsapp_qr') === 'whatsapp_qr') {
      if (Number(bootCfg.manual_disconnect) === 1) {
        qrState = { ...qrState, status: 'disconnected', error: '' };
        updateConfigStatusFields({ connected: false, connectionStatus: 'disconnected' });
        console.log('[WhatsApp] Manual disconnect preference persisted — staying disconnected until resumed by administrator.');
      } else if (hasSavedEncryptedSession()) {
        setTimeout(() => {
          startQrConnection({ isAutoReconnect: true }).catch(err => console.warn('[WhatsApp Boot Restore]:', err.message));
        }, 1200);
      } else if (bootCfg.verified_display_phone) {
        const msg = 'Saved WhatsApp session credentials were missing or revoked. Scan the QR code once to re-authenticate.';
        qrState = { ...qrState, status: 'auth_required', error: msg };
        updateConfigStatusFields({ connected: false, connectionStatus: 'auth_required', lastError: msg });
      }
    }
  }

  function getRawConfig() {
    const row = sqlite.prepare('SELECT * FROM whatsapp_config WHERE id = 1').get();
    const envToken = process.env.WHATSAPP_ACCESS_TOKEN || '';
    const envPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
    const envWabaId = process.env.WHATSAPP_WABA_ID || '';
    const envApiVersion = process.env.WHATSAPP_API_VERSION || '';
    const decryptedToken = decryptSecret(row.access_token_enc) || envToken;
    return {
      ...row,
      phone_number_id: row.phone_number_id || envPhoneId,
      waba_id: row.waba_id || envWabaId,
      api_version: row.api_version || envApiVersion || DEFAULT_API_VERSION,
      accessToken: decryptedToken
    };
  }

  function markProviderDelivered(providerMessageId) {
    if (!providerMessageId) return 0;
    const res = sqlite.prepare(`
      UPDATE whatsapp_notifications
      SET delivery_status = 'delivered'
      WHERE provider_message_id = ? AND delivery_status = 'sent'
    `).run(String(providerMessageId));
    return res ? Number(res.changes || 0) : 0;
  }

  function processWebhookStatus(body) {
    let updated = 0;
    const entries = (body && Array.isArray(body.entry)) ? body.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const statuses = (change.value && Array.isArray(change.value.statuses)) ? change.value.statuses : [];
        for (const s of statuses) {
          if (s && s.id && (s.status === 'delivered' || s.status === 'read')) {
            updated += markProviderDelivered(s.id);
          } else if (s && s.id && s.status === 'failed') {
            const errText = (s.errors && s.errors[0] && (s.errors[0].title || s.errors[0].message)) || 'Delivery failed via provider webhook';
            sqlite.prepare("UPDATE whatsapp_notifications SET delivery_status = 'failed', error_details = ? WHERE provider_message_id = ? AND delivery_status != 'delivered'")
              .run(errText, String(s.id));
          }
        }
      }
    }
    return updated;
  }

  // Safe frontend view (NEVER exposes accessToken or encrypted auth credentials!)
  function getPublicConfig() {
    const raw = getRawConfig();
    const counts = sqlite.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN delivery_status = 'sent' THEN 1 ELSE 0 END) as sent,
        SUM(CASE WHEN delivery_status = 'delivered' THEN 1 ELSE 0 END) as delivered,
        SUM(CASE WHEN delivery_status = 'failed' THEN 1 ELSE 0 END) as failed,
        SUM(CASE WHEN delivery_status = 'pending' THEN 1 ELSE 0 END) as pending,
        SUM(CASE WHEN delivery_status = 'sending' THEN 1 ELSE 0 END) as sending
      FROM whatsapp_notifications
    `).get();
    const provider = raw.provider || 'whatsapp_qr';
    const isConnected = provider === 'whatsapp_qr'
      ? isSocketHealthy()
      : (raw.connected === 1 && Boolean(raw.phone_number_id) && Boolean(raw.accessToken));

    let connectionStatus = 'disconnected';
    if (provider === 'whatsapp_qr') {
      if (isConnected) connectionStatus = 'connected';
      else if (qrState.status === 'auth_required' || raw.connection_status === 'auth_required') connectionStatus = 'auth_required';
      else if (qrState.status === 'reconnecting' || qrState.status === 'connecting' || Boolean(reconnectTimer)) connectionStatus = 'reconnecting';
      else if (qrState.status === 'qr_ready') connectionStatus = 'auth_required';
      else connectionStatus = 'disconnected';
    } else {
      connectionStatus = isConnected ? 'connected' : 'disconnected';
    }

    return {
      provider,
      senderPhone: raw.sender_phone || DEFAULT_SENDER_PHONE,
      senderPhoneE164: raw.sender_phone_e164 || DEFAULT_SENDER_E164,
      phoneNumberId: raw.phone_number_id || '',
      wabaId: raw.waba_id || '',
      apiVersion: raw.api_version || DEFAULT_API_VERSION,
      deliveryMode: raw.delivery_mode || 'text',
      templateName: raw.template_name || '',
      templateLang: raw.template_lang || 'en',
      hasAccessToken: Boolean(raw.accessToken),
      connected: isConnected,
      connectionStatus, // 'connected' | 'reconnecting' | 'disconnected' | 'auth_required'
      manualDisconnect: Number(raw.manual_disconnect) === 1,
      reconnectAttempts: Number(reconnectAttempts || raw.reconnect_attempts || 0),
      qrStatus: provider === 'whatsapp_qr' ? qrState.status : 'disconnected',
      qrDataUrl: provider === 'whatsapp_qr' ? (qrState.qrDataUrl || '') : '',
      qrUpdatedAt: provider === 'whatsapp_qr' ? (qrState.qrUpdatedAt || '') : '',
      pairingCode: provider === 'whatsapp_qr' ? (qrState.pairingCode || '') : '',
      hasSavedSession: hasSavedQrSession(),
      verifiedName: (provider === 'whatsapp_qr' && qrState.linkedName) ? qrState.linkedName : (raw.verified_name || ''),
      verifiedDisplayPhone: (provider === 'whatsapp_qr' && qrState.linkedPhone) ? qrState.linkedPhone : (raw.verified_display_phone || ''),
      lastVerifiedAt: raw.last_verified_at || '',
      lastConnectedAt: raw.last_connected_at || raw.last_verified_at || '',
      lastDisconnectedAt: raw.last_disconnected_at || '',
      lastHealthCheckAt: raw.last_health_check_at || '',
      lastError: (provider === 'whatsapp_qr' && qrState.error) ? qrState.error : (raw.last_error || ''),
      loanNotifPrefs: normalizeLoanNotifPrefs(raw.loan_notif_prefs),
      updatedAt: raw.updated_at || '',
      stats: {
        total: Number(counts.total || 0),
        sent: Number(counts.sent || 0),
        delivered: Number(counts.delivered || 0),
        failed: Number(counts.failed || 0),
        pending: Number(counts.pending || 0),
        sending: Number(counts.sending || 0)
      }
    };
  }

  function updateConfig(payload = {}) {
    const current = getRawConfig();
    const provider = payload.provider === 'meta_cloud_api'
      ? 'meta_cloud_api'
      : (payload.provider === 'whatsapp_qr' ? 'whatsapp_qr' : (current.provider || 'whatsapp_qr'));
    const senderPhoneRaw = payload.senderPhone !== undefined ? String(payload.senderPhone).trim() : current.sender_phone;
    const senderE164 = normalizeToE164(senderPhoneRaw);
    if (!senderE164) {
      const err = new Error('Invalid sender WhatsApp phone number. Example: 07511946651 or +9647511946651.');
      err.status = 400;
      throw err;
    }

    const phoneNumberId = payload.phoneNumberId !== undefined ? String(payload.phoneNumberId).trim() : (current.phone_number_id || '');
    const wabaId = payload.wabaId !== undefined ? String(payload.wabaId).trim() : (current.waba_id || '');
    const apiVersion = payload.apiVersion !== undefined
      ? (String(payload.apiVersion).trim() || DEFAULT_API_VERSION)
      : (current.api_version || DEFAULT_API_VERSION);
    const deliveryMode = payload.deliveryMode === 'template' ? 'template' : (payload.deliveryMode === 'text' ? 'text' : (current.delivery_mode || 'text'));
    const templateName = payload.templateName !== undefined ? String(payload.templateName).trim() : (current.template_name || '');
    const templateLang = payload.templateLang !== undefined ? (String(payload.templateLang).trim() || 'en') : (current.template_lang || 'en');
    const loanNotifPrefs = payload.loanNotifPrefs !== undefined
      ? normalizeLoanNotifPrefs({ ...normalizeLoanNotifPrefs(current.loan_notif_prefs), ...payload.loanNotifPrefs })
      : normalizeLoanNotifPrefs(current.loan_notif_prefs);

    let accessTokenEnc = current.access_token_enc || '';
    let credentialsChanged = false;

    if (payload.accessToken !== undefined && String(payload.accessToken).trim() !== '') {
      accessTokenEnc = encryptSecret(String(payload.accessToken).trim());
      credentialsChanged = true;
    }
    if (provider !== (current.provider || 'whatsapp_qr') || senderE164 !== current.sender_phone_e164 || phoneNumberId !== (current.phone_number_id || '')) {
      credentialsChanged = true;
    }
    if (provider === 'meta_cloud_api' && activeSock) {
      setManualDisconnectFlag(true);
      stopActiveSocket();
      qrState = { status: 'disconnected', qrDataUrl: '', qrUpdatedAt: '', pairingCode: '', linkedPhone: '', linkedName: '', error: '' };
    }

    // Never claim connected just from saving phone number or credentials — require provider verification
    const connected = credentialsChanged ? 0 : current.connected;
    const verifiedName = credentialsChanged ? '' : (current.verified_name || '');
    const verifiedDisplayPhone = credentialsChanged ? '' : (current.verified_display_phone || '');
    const lastVerifiedAt = credentialsChanged ? '' : (current.last_verified_at || '');
    const lastError = credentialsChanged ? '' : (current.last_error || '');

    sqlite.prepare(`
      UPDATE whatsapp_config
      SET provider = ?, sender_phone = ?, sender_phone_e164 = ?, phone_number_id = ?, waba_id = ?,
          access_token_enc = ?, api_version = ?, delivery_mode = ?, template_name = ?,
          template_lang = ?, connected = ?, verified_name = ?, verified_display_phone = ?,
          last_verified_at = ?, last_error = ?, loan_notif_prefs = ?, updated_at = ?
      WHERE id = 1
    `).run(
      provider,
      senderPhoneRaw,
      senderE164,
      phoneNumberId,
      wabaId,
      accessTokenEnc,
      apiVersion,
      deliveryMode,
      templateName,
      templateLang,
      connected,
      verifiedName,
      verifiedDisplayPhone,
      lastVerifiedAt,
      lastError,
      JSON.stringify(loanNotifPrefs),
      new Date().toISOString()
    );

    return getPublicConfig();
  }

  async function testConnection() {
    const cfg = getRawConfig();
    const now = new Date().toISOString();

    if ((cfg.provider || 'whatsapp_qr') === 'whatsapp_qr') {
      if (isSocketHealthy()) {
        const linkedPhone = extractJidPhone(activeSock.user.id);
        const linkedName = activeSock.user.name || 'WhatsApp Linked Device';
        let warning = '';
        if (linkedPhone && cfg.sender_phone_e164 && linkedPhone !== cfg.sender_phone_e164) {
          warning = `Linked device phone (${linkedPhone}) differs from configured sender (${cfg.sender_phone_e164}). Messages will be sent from ${linkedPhone}.`;
        }
        updateConfigStatusFields({
          connected: true,
          connectionStatus: 'connected',
          verifiedName: linkedName,
          verifiedDisplayPhone: linkedPhone,
          lastVerifiedAt: now,
          lastHealthCheckAt: now,
          lastError: ''
        });
        return {
          ok: true,
          connected: true,
          verifiedName: linkedName,
          verifiedDisplayPhone: linkedPhone,
          warning,
          config: getPublicConfig()
        };
      }
      const msg = qrState.status === 'reconnecting'
        ? 'WhatsApp is currently reconnecting automatically using your saved session. Please wait a few seconds and check again.'
        : hasSavedQrSession() && isManualDisconnected()
          ? 'WhatsApp is manually disconnected. Click "Reconnect" to resume using your saved session.'
          : 'WhatsApp Linked Device is not connected yet. Click "Connect via QR Code" and scan with WhatsApp on 07511946651 (Linked Devices).';
      updateConfigStatusFields({ connected: false, lastError: msg });
      return { ok: false, connected: false, error: msg, config: getPublicConfig() };
    }

    if (!cfg.phone_number_id || !cfg.accessToken) {
      const msg = 'Meta WhatsApp Business Cloud API credentials are required (Phone Number ID and Access Token). Entering a phone number alone does not establish a connection.';
      sqlite.prepare('UPDATE whatsapp_config SET connected = 0, last_error = ?, updated_at = ? WHERE id = 1').run(msg, now);
      return { ok: false, connected: false, error: msg, config: getPublicConfig() };
    }

    const url = `https://graph.facebook.com/${encodeURIComponent(cfg.api_version)}/${encodeURIComponent(cfg.phone_number_id)}?fields=display_phone_number,verified_name,quality_rating,code_verification_status`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const res = await httpFetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${cfg.accessToken}` },
        signal: controller.signal
      });
      clearTimeout(timer);

      let data = {};
      try { data = await res.json(); } catch (_) {}

      if (!res.ok || data.error) {
        const providerErr = (data.error && (data.error.message || data.error.error_user_msg)) || `WhatsApp provider returned HTTP ${res.status}`;
        sqlite.prepare('UPDATE whatsapp_config SET connected = 0, verified_name = "", verified_display_phone = "", last_error = ?, updated_at = ? WHERE id = 1')
          .run(providerErr, now);
        return { ok: false, connected: false, error: providerErr, config: getPublicConfig() };
      }

      const verifiedName = data.verified_name || 'WhatsApp Business Account';
      const verifiedDisplayPhone = data.display_phone_number || cfg.sender_phone_e164;
      let warning = '';
      const providerE164 = normalizeToE164(verifiedDisplayPhone);
      if (providerE164 && cfg.sender_phone_e164 && providerE164 !== cfg.sender_phone_e164) {
        warning = `Connected to Meta Cloud API (${verifiedDisplayPhone}), which differs from configured sender number (${cfg.sender_phone_e164}).`;
      }

      sqlite.prepare(`
        UPDATE whatsapp_config
        SET connected = 1, verified_name = ?, verified_display_phone = ?, last_verified_at = ?, last_error = '', updated_at = ?
        WHERE id = 1
      `).run(verifiedName, verifiedDisplayPhone, now, now);

      return {
        ok: true,
        connected: true,
        verifiedName,
        verifiedDisplayPhone,
        warning,
        config: getPublicConfig()
      };
    } catch (err) {
      const msg = err.name === 'AbortError'
        ? 'Timed out while contacting Meta WhatsApp Cloud API.'
        : `Could not connect to Meta WhatsApp Cloud API: ${err.message}`;
      sqlite.prepare('UPDATE whatsapp_config SET connected = 0, last_error = ?, updated_at = ? WHERE id = 1').run(msg, now);
      return { ok: false, connected: false, error: msg, config: getPublicConfig() };
    }
  }

  // Manual Disconnect (default: pauses connection, stops auto-reconnect, persists preference, KEEPS encrypted session!)
  // Logout / Unlink ({ unlink: true } or { clearCredentials: true }): revokes linked device & wipes stored credentials.
  async function disconnect({ clearCredentials = false, unlink = false } = {}) {
    const now = new Date().toISOString();
    const shouldUnlink = Boolean(unlink || clearCredentials);
    setManualDisconnectFlag(true);
    reconnectAttempts = 0;
    consecutiveBadSession = 0;

    if (activeSock) {
      if (shouldUnlink) {
        try {
          if (qrState.status === 'connected') {
            await activeSock.logout();
          }
        } catch (_) {}
      }
      stopActiveSocket();
    } else {
      clearReconnectTimer();
    }

    if (shouldUnlink) {
      clearSavedQrSession();
    }

    qrState = {
      status: 'disconnected',
      qrDataUrl: '',
      qrUpdatedAt: '',
      pairingCode: '',
      linkedPhone: '',
      linkedName: '',
      error: ''
    };

    if (shouldUnlink) {
      sqlite.prepare(`
        UPDATE whatsapp_config
        SET connected = 0, connection_status = 'disconnected', manual_disconnect = 1,
            access_token_enc = CASE WHEN ? = 1 THEN '' ELSE access_token_enc END,
            phone_number_id = CASE WHEN ? = 1 THEN '' ELSE phone_number_id END,
            waba_id = CASE WHEN ? = 1 THEN '' ELSE waba_id END,
            verified_name = '', verified_display_phone = '', last_verified_at = '',
            last_disconnected_at = ?, last_error = '', reconnect_attempts = 0, updated_at = ?
        WHERE id = 1
      `).run(clearCredentials ? 1 : 0, clearCredentials ? 1 : 0, clearCredentials ? 1 : 0, now, now);
    } else {
      // Pause/Disconnect only: preserve verified device metadata & encrypted session so Reconnect needs NO QR scan
      sqlite.prepare(`
        UPDATE whatsapp_config
        SET connected = 0, connection_status = 'disconnected', manual_disconnect = 1,
            last_disconnected_at = ?, last_error = '', reconnect_attempts = 0, updated_at = ?
        WHERE id = 1
      `).run(now, now);
    }
    return getPublicConfig();
  }

  // ==========================================
  // RECIPIENT PREFERENCES (TIED TO ERP USERS)
  // ==========================================
  function getRecipients() {
    const users = erpDb.getAllUsers();
    const prefsRows = sqlite.prepare('SELECT * FROM whatsapp_recipient_prefs').all();
    const prefMap = new Map(prefsRows.map(p => [p.user_id, p]));

    return users.map(u => {
      const pref = prefMap.get(u.id);
      const allowed = allowedCategoriesForRole(u.role);
      let cats = [];
      if (pref) {
        try {
          const parsed = JSON.parse(pref.categories || '[]');
          if (Array.isArray(parsed)) cats = parsed.filter(c => allowed.includes(c));
        } catch (_) {}
      } else {
        // Default categories selected when admin opts the user in (still disabled until admin enables)
        cats = [...allowed];
      }
      const effectivePhone = (pref && pref.whatsapp_number) ? pref.whatsapp_number : (u.phone || '');
      return {
        userId: u.id,
        name: u.name,
        username: u.username,
        role: u.role,
        partner: u.partner || 'Staff',
        active: Boolean(u.active),
        userPhone: u.phone || '',
        whatsappNumber: effectivePhone,
        whatsappNumberE164: normalizeToE164(effectivePhone) || '',
        enabled: Boolean(pref && pref.enabled === 1 && u.active),
        categories: cats,
        allowedCategories: allowed,
        updatedAt: pref ? pref.updated_at : ''
      };
    });
  }

  function updateRecipient(userId, payload = {}) {
    const user = erpDb.getUserById(userId);
    if (!user) {
      const err = new Error('ERP user not found.');
      err.status = 404;
      throw err;
    }

    const existingPref = sqlite.prepare('SELECT * FROM whatsapp_recipient_prefs WHERE user_id = ?').get(userId);
    const enabled = payload.enabled !== undefined ? (payload.enabled ? 1 : 0) : (existingPref ? existingPref.enabled : 0);
    const rawNumber = payload.whatsappNumber !== undefined
      ? String(payload.whatsappNumber).trim()
      : (existingPref ? (existingPref.whatsapp_number || '') : (user.phone || ''));

    let normalizedE164 = '';
    if (rawNumber) {
      normalizedE164 = normalizeToE164(rawNumber);
      if (!normalizedE164) {
        const err = new Error(`Invalid WhatsApp phone number for ${user.name}. Use a valid phone number (e.g. 0750 123 4567 or +9647501234567).`);
        err.status = 400;
        throw err;
      }
    }
    if (enabled === 1 && !normalizedE164) {
      const err = new Error(`Cannot enable WhatsApp notifications for ${user.name} without a valid WhatsApp phone number.`);
      err.status = 400;
      throw err;
    }
    if (enabled === 1 && !user.active) {
      const err = new Error(`Cannot enable WhatsApp notifications for suspended user ${user.name}.`);
      err.status = 400;
      throw err;
    }

    // Enforce existing ERP role permissions strictly
    const allowed = allowedCategoriesForRole(user.role);
    let categories;
    if (Array.isArray(payload.categories)) {
      categories = Array.from(new Set(payload.categories.filter(c => allowed.includes(c))));
    } else if (existingPref) {
      try {
        categories = JSON.parse(existingPref.categories || '[]').filter(c => allowed.includes(c));
      } catch (_) {
        categories = [...allowed];
      }
    } else {
      categories = [...allowed];
    }

    const now = new Date().toISOString();
    sqlite.prepare(`
      INSERT INTO whatsapp_recipient_prefs (user_id, enabled, whatsapp_number, categories, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        enabled = excluded.enabled,
        whatsapp_number = excluded.whatsapp_number,
        categories = excluded.categories,
        updated_at = excluded.updated_at
    `).run(userId, enabled, rawNumber, JSON.stringify(categories), now);

    // Keep user profile phone synced if user had no phone set yet
    if (rawNumber && !user.phone) {
      try { erpDb.updateUserPhone(userId, rawNumber); } catch (_) {}
    }

    return getRecipients().find(r => r.userId === userId);
  }

  // ==========================================
  // PROVIDER MESSAGE DELIVERY (QR LINKED DEVICE OR META CLOUD API)
  // ==========================================
  async function sendViaProvider({ toE164, messageBody, payloadMeta = {} }) {
    const cfg = getRawConfig();
    const toDigits = toMetaPhoneDigits(toE164);
    if (!toDigits) {
      return { ok: false, error: `Invalid recipient WhatsApp number: ${toE164}` };
    }

    if ((cfg.provider || 'whatsapp_qr') === 'whatsapp_qr') {
      if (!isSocketHealthy()) {
        return {
          ok: false,
          transient: true,
          error: qrState.status === 'reconnecting'
            ? 'WhatsApp is reconnecting — message remains queued and will send automatically once restored.'
            : 'WhatsApp Linked Device is not connected. Message is queued and will send automatically once connected.'
        };
      }
      try {
        let jid = `${toDigits}@s.whatsapp.net`;
        try {
          const check = await activeSock.onWhatsApp(toDigits);
          if (Array.isArray(check) && check.length > 0) {
            if (!check[0].exists) {
              return { ok: false, permanent: true, error: `Recipient number ${toE164} is not registered on WhatsApp.` };
            }
            if (check[0].jid) jid = check[0].jid;
          }
        } catch (_) {
          // Fall back to standard JID if onWhatsApp lookup is temporarily unavailable
        }
        const sent = await activeSock.sendMessage(jid, { text: messageBody });
        lastSocketActivityAt = Date.now();
        const providerMessageId = (sent && sent.key && sent.key.id) || '';
        return { ok: true, providerMessageId };
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        const isConnErr = /Connection Closed|not open|Stream Errored|timed out|ECONNRESET|socket/i.test(msg);
        if (isConnErr && !isManualDisconnected() && hasSavedEncryptedSession()) {
          runHealthCheck();
        }
        return { ok: false, transient: true, error: `WhatsApp send failed: ${msg}` };
      }
    }

    if (cfg.connected !== 1 || !cfg.phone_number_id || !cfg.accessToken) {
      return {
        ok: false,
        transient: false,
        error: 'WhatsApp Business Cloud API is not connected. Verify sender connection in WhatsApp Settings, then retry.'
      };
    }

    const url = `https://graph.facebook.com/${encodeURIComponent(cfg.api_version)}/${encodeURIComponent(cfg.phone_number_id)}/messages`;

    let body;
    if (cfg.delivery_mode === 'template' && cfg.template_name) {
      body = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toDigits,
        type: 'template',
        template: {
          name: cfg.template_name,
          language: { code: cfg.template_lang || 'en' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: String(payloadMeta.transactionRef || payloadMeta.eventType || 'ERP') },
                { type: 'text', text: messageBody.slice(0, 1024) }
              ]
            }
          ]
        }
      };
    } else {
      body = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toDigits,
        type: 'text',
        text: {
          preview_url: false,
          body: messageBody
        }
      };
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const res = await httpFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.accessToken}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      clearTimeout(timer);

      let data = {};
      try { data = await res.json(); } catch (_) {}

      if (!res.ok || data.error) {
        const providerErr = (data.error && (data.error.message || data.error.error_user_msg)) || `WhatsApp API error (HTTP ${res.status})`;
        return { ok: false, error: providerErr };
      }

      const providerMessageId = (data.messages && data.messages[0] && data.messages[0].id) || '';
      return { ok: true, providerMessageId };
    } catch (err) {
      return {
        ok: false,
        error: err.name === 'AbortError'
          ? 'WhatsApp delivery timed out.'
          : `WhatsApp network error: ${err.message}`
      };
    }
  }

  // ==========================================
  // CORE EVENT DISPATCHER (IDEMPOTENT, NON-BLOCKING)
  // ==========================================
  function resolveAuthorizedRecipients(matchCategories) {
    const cats = Array.isArray(matchCategories) ? matchCategories : [matchCategories];
    const allRecipients = getRecipients();
    return allRecipients.filter(r => {
      if (!r.active || !r.enabled) return false;
      if (!r.whatsappNumberE164) return false;
      // Check role authorization AND user preference
      const allowedForRole = allowedCategoriesForRole(r.role);
      const authorizedMatch = cats.some(c => allowedForRole.includes(c) && r.categories.includes(c));
      return authorizedMatch;
    });
  }

  function dispatchEvent({
    idempotencyKey,
    eventType,
    category,
    matchCategories,
    messageType,
    transactionRef,
    messageBody,
    payloadMeta = {},
    performedBy = 'Admin'
  }) {
    const categoriesToMatch = matchCategories && matchCategories.length > 0 ? matchCategories : [category];
    const recipients = resolveAuthorizedRecipients(categoriesToMatch);
    if (recipients.length === 0) {
      return Promise.resolve([]);
    }

    const eventId = generateId('WAE');
    const createdAt = new Date().toISOString();
    const safeKey = String(idempotencyKey || `${eventType}:${transactionRef || eventId}`);
    const payloadStr = JSON.stringify({ ...payloadMeta, eventType, category, transactionRef });

    const insertStmt = sqlite.prepare(`
      INSERT OR IGNORE INTO whatsapp_notifications (
        id, event_id, idempotency_key, event_type, category, message_type,
        transaction_ref, recipient_user_id, recipient_name, recipient_role,
        recipient_phone, message_body, payload_json, delivery_status,
        provider_message_id, error_details, retry_count, created_at, sent_at, performed_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', '', 0, ?, '', ?)
    `);

    const queued = [];
    for (const r of recipients) {
      const notifId = generateId('WAN');
      const res = insertStmt.run(
        notifId,
        eventId,
        safeKey,
        eventType,
        category,
        messageType,
        String(transactionRef || ''),
        r.userId,
        r.name,
        r.role,
        r.whatsappNumberE164,
        messageBody,
        payloadStr,
        createdAt,
        performedBy
      );
      if (res && res.changes > 0) {
        queued.push({
          id: notifId,
          toE164: r.whatsappNumberE164,
          messageBody,
          payloadMeta: { ...payloadMeta, eventType, transactionRef }
        });
      }
    }

    if (queued.length === 0) {
      return Promise.resolve([]);
    }

    // Check if provider is currently ready to send; if QR mode is temporarily offline/reconnecting,
    // keep rows safely in 'pending' so the background worker drains them automatically on reconnect!
    const cfg = getRawConfig();
    const isQrMode = (cfg.provider || 'whatsapp_qr') === 'whatsapp_qr';
    if (isQrMode && !isSocketHealthy()) {
      const waitNote = qrState.status === 'reconnecting'
        ? 'Queued while WhatsApp is reconnecting — will send automatically once restored.'
        : isManualDisconnected()
          ? 'Queued while WhatsApp is manually disconnected — will send once reconnected.'
          : 'Queued while WhatsApp is offline — will send automatically once connected.';
      const noteStmt = sqlite.prepare("UPDATE whatsapp_notifications SET error_details = ?, updated_at = ? WHERE id = ? AND delivery_status = 'pending'");
      const nowIso = new Date().toISOString();
      for (const item of queued) {
        noteStmt.run(waitNote, nowIso, item.id);
      }
      return Promise.resolve(queued.map(item => ({ id: item.id, ok: false, queued: true, status: 'pending', error: waitNote })));
    }

    // Immediately process the newly queued items via the atomic queue worker (non-blocking for ERP commits)
    return processPendingQueue({ targetIds: queued.map(q => q.id) });
  }

  // ==========================================
  // PERSISTENT NOTIFICATION QUEUE WORKER (PENDING -> SENDING -> SENT / FAILED)
  // ==========================================
  const QUEUE_RETRY_DELAYS_SEC = [10, 30, 90, 240, 600];

  async function processPendingQueue({ targetIds = null } = {}) {
    if (isShuttingDown || queueProcessing) return [];

    const cfg = getRawConfig();
    const isQrMode = (cfg.provider || 'whatsapp_qr') === 'whatsapp_qr';
    if (isQrMode && !isSocketHealthy()) {
      return [];
    }

    queueProcessing = true;
    const results = [];
    try {
      const nowIso = new Date().toISOString();

      // Crash recovery: reset any orphaned 'sending' rows older than 2 minutes without provider_message_id back to 'pending'
      const staleCutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
      sqlite.prepare(`
        UPDATE whatsapp_notifications
        SET delivery_status = 'pending', updated_at = ?
        WHERE delivery_status = 'sending'
          AND (provider_message_id = '' OR provider_message_id IS NULL)
          AND (updated_at = '' OR updated_at <= ?)
      `).run(nowIso, staleCutoff);

      let dueRows;
      if (Array.isArray(targetIds) && targetIds.length > 0) {
        const placeholders = targetIds.map(() => '?').join(',');
        dueRows = sqlite.prepare(`
          SELECT * FROM whatsapp_notifications
          WHERE id IN (${placeholders}) AND delivery_status = 'pending'
          ORDER BY created_at ASC
        `).all(...targetIds);
      } else {
        dueRows = sqlite.prepare(`
          SELECT * FROM whatsapp_notifications
          WHERE delivery_status = 'pending'
            AND (next_retry_at = '' OR next_retry_at IS NULL OR next_retry_at <= ?)
          ORDER BY created_at ASC
          LIMIT 25
        `).all(nowIso);
      }

      for (const row of dueRows) {
        if (isShuttingDown) break;
        if (isQrMode && !isSocketHealthy()) break;

        // Re-verify recipient authorization before sending queued messages
        const user = erpDb.getUserById(row.recipient_user_id);
        if (!user || !user.active || !allowedCategoriesForRole(user.role).includes(row.category)) {
          sqlite.prepare(`
            UPDATE whatsapp_notifications
            SET delivery_status = 'failed', error_details = ?, updated_at = ?
            WHERE id = ? AND delivery_status = 'pending'
          `).run('Recipient account is inactive or unauthorized for this category.', new Date().toISOString(), row.id);
          continue;
        }

        // Atomic claim: pending -> sending (guarantees zero duplicate sends!)
        const claimTs = new Date().toISOString();
        const claim = sqlite.prepare(`
          UPDATE whatsapp_notifications
          SET delivery_status = 'sending', updated_at = ?
          WHERE id = ? AND delivery_status = 'pending'
        `).run(claimTs, row.id);
        if (!claim || claim.changes === 0) continue;

        let payloadMeta = {};
        try { payloadMeta = JSON.parse(row.payload_json || '{}'); } catch (_) {}

        try {
          const result = await sendViaProvider({
            toE164: row.recipient_phone,
            messageBody: row.message_body,
            payloadMeta
          });

          const doneTs = new Date().toISOString();
          if (result.ok) {
            sqlite.prepare(`
              UPDATE whatsapp_notifications
              SET delivery_status = 'sent', provider_message_id = ?, error_details = '', next_retry_at = '', sent_at = ?, updated_at = ?
              WHERE id = ?
            `).run(result.providerMessageId || '', doneTs, doneTs, row.id);
            results.push({ id: row.id, ok: true, providerMessageId: result.providerMessageId || '' });
          } else {
            const nextCount = Number(row.retry_count || 0) + 1;
            const maxRetries = Number(row.max_retries || 5);
            const shouldRequeue = Boolean(result.transient && !result.permanent && nextCount < maxRetries);
            if (shouldRequeue) {
              const backoffSec = QUEUE_RETRY_DELAYS_SEC[Math.min(nextCount - 1, QUEUE_RETRY_DELAYS_SEC.length - 1)];
              const nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
              sqlite.prepare(`
                UPDATE whatsapp_notifications
                SET delivery_status = 'pending', retry_count = ?, next_retry_at = ?, error_details = ?, updated_at = ?
                WHERE id = ?
              `).run(nextCount, nextRetryAt, result.error || 'Temporary delivery failure — scheduled for retry', doneTs, row.id);
            } else {
              sqlite.prepare(`
                UPDATE whatsapp_notifications
                SET delivery_status = 'failed', retry_count = ?, next_retry_at = '', error_details = ?, updated_at = ?
                WHERE id = ?
              `).run(result.permanent ? Number(row.retry_count || 0) : nextCount, result.error || 'Delivery failed', doneTs, row.id);
            }
            results.push({ id: row.id, ok: false, error: result.error || 'Delivery failed', requeued: shouldRequeue });
          }
        } catch (err) {
          const doneTs = new Date().toISOString();
          const nextCount = Number(row.retry_count || 0) + 1;
          const maxRetries = Number(row.max_retries || 5);
          if (nextCount < maxRetries) {
            const backoffSec = QUEUE_RETRY_DELAYS_SEC[Math.min(nextCount - 1, QUEUE_RETRY_DELAYS_SEC.length - 1)];
            const nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
            sqlite.prepare(`
              UPDATE whatsapp_notifications
              SET delivery_status = 'pending', retry_count = ?, next_retry_at = ?, error_details = ?, updated_at = ?
              WHERE id = ?
            `).run(nextCount, nextRetryAt, err.message || 'Delivery exception — scheduled for retry', doneTs, row.id);
          } else {
            sqlite.prepare(`
              UPDATE whatsapp_notifications
              SET delivery_status = 'failed', retry_count = ?, next_retry_at = '', error_details = ?, updated_at = ?
              WHERE id = ?
            `).run(nextCount, err.message || 'Delivery exception', doneTs, row.id);
          }
          results.push({ id: row.id, ok: false, error: err.message });
        }
      }
    } finally {
      queueProcessing = false;
    }
    return results;
  }

  // ==========================================
  // RETRY FAILED NOTIFICATION (DUPLICATE-SAFE)
  // ==========================================
  async function retryNotification(notificationId) {
    const row = sqlite.prepare('SELECT * FROM whatsapp_notifications WHERE id = ?').get(notificationId);
    if (!row) {
      const err = new Error('Notification record not found.');
      err.status = 404;
      throw err;
    }
    if (row.delivery_status === 'sent' || row.delivery_status === 'delivered') {
      const err = new Error('This notification was already delivered successfully. Duplicate retry prevented.');
      err.status = 409;
      throw err;
    }

    // Verify recipient is still active & authorized before retrying
    const user = erpDb.getUserById(row.recipient_user_id);
    if (!user || !user.active) {
      const err = new Error('Recipient account is no longer active. Retry blocked for security.');
      err.status = 403;
      throw err;
    }
    if (!allowedCategoriesForRole(user.role).includes(row.category)) {
      const err = new Error('Recipient role is not authorized for this notification category.');
      err.status = 403;
      throw err;
    }

    // Atomic guard to prevent concurrent double-retry
    const lockRes = sqlite.prepare(`
      UPDATE whatsapp_notifications
      SET delivery_status = 'sending', retry_count = retry_count + 1, next_retry_at = '', updated_at = ?
      WHERE id = ? AND delivery_status NOT IN ('sent', 'delivered', 'sending')
    `).run(new Date().toISOString(), notificationId);

    if (!lockRes || lockRes.changes === 0) {
      const err = new Error('Notification was already delivered or is currently sending.');
      err.status = 409;
      throw err;
    }

    let payloadMeta = {};
    try { payloadMeta = JSON.parse(row.payload_json || '{}'); } catch (_) {}

    const result = await sendViaProvider({
      toE164: row.recipient_phone,
      messageBody: row.message_body,
      payloadMeta
    });

    const doneTs = new Date().toISOString();
    if (result.ok) {
      sqlite.prepare(`
        UPDATE whatsapp_notifications
        SET delivery_status = 'sent', provider_message_id = ?, error_details = '', next_retry_at = '', sent_at = ?, updated_at = ?
        WHERE id = ?
      `).run(result.providerMessageId || '', doneTs, doneTs, notificationId);
    } else {
      sqlite.prepare(`
        UPDATE whatsapp_notifications
        SET delivery_status = 'failed', error_details = ?, updated_at = ?
        WHERE id = ?
      `).run(result.error || 'Retry failed', doneTs, notificationId);
    }

    return {
      ok: result.ok,
      error: result.error || '',
      notification: mapNotificationRow(sqlite.prepare('SELECT * FROM whatsapp_notifications WHERE id = ?').get(notificationId))
    };
  }

  function mapNotificationRow(r) {
    if (!r) return null;
    return {
      id: r.id,
      eventId: r.event_id,
      idempotencyKey: r.idempotency_key,
      eventType: r.event_type,
      category: r.category,
      messageType: r.message_type,
      transactionRef: r.transaction_ref,
      recipientUserId: r.recipient_user_id,
      recipientName: r.recipient_name,
      recipientRole: r.recipient_role,
      recipientPhone: r.recipient_phone,
      messageBody: r.message_body,
      deliveryStatus: r.delivery_status,
      providerMessageId: r.provider_message_id || '',
      errorDetails: r.error_details || '',
      retryCount: Number(r.retry_count || 0),
      createdAt: r.created_at,
      sentAt: r.sent_at || '',
      performedBy: r.performed_by || ''
    };
  }

  function getNotificationHistory({ status, category, eventType, limit = 100 } = {}) {
    const where = [];
    const params = [];
    if (status && ['sent', 'delivered', 'failed', 'pending', 'sending'].includes(status)) {
      where.push('delivery_status = ?');
      params.push(status);
    }
    if (category && ALL_CATEGORY_KEYS.includes(category)) {
      where.push('category = ?');
      params.push(category);
    }
    if (eventType) {
      where.push('event_type = ?');
      params.push(eventType);
    }
    const maxLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const sql = `SELECT * FROM whatsapp_notifications ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`;
    params.push(maxLimit);
    const rows = sqlite.prepare(sql).all(...params).map(mapNotificationRow);

    const counts = sqlite.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN delivery_status = 'sent' THEN 1 ELSE 0 END) as sent,
        SUM(CASE WHEN delivery_status = 'delivered' THEN 1 ELSE 0 END) as delivered,
        SUM(CASE WHEN delivery_status = 'failed' THEN 1 ELSE 0 END) as failed,
        SUM(CASE WHEN delivery_status = 'pending' THEN 1 ELSE 0 END) as pending,
        SUM(CASE WHEN delivery_status = 'sending' THEN 1 ELSE 0 END) as sending
      FROM whatsapp_notifications
    `).get();

    return {
      notifications: rows,
      summary: {
        total: Number(counts.total || 0),
        sent: Number(counts.sent || 0),
        delivered: Number(counts.delivered || 0),
        failed: Number(counts.failed || 0),
        pending: Number(counts.pending || 0),
        sending: Number(counts.sending || 0)
      }
    };
  }

  // ==========================================
  // FINANCIAL EVENT TRIGGERS (CALLED AFTER COMMIT)
  // ==========================================

  // A (Income), B (Expense / Drawing), C (Transfer)
  function notifyTransactionCreated({ tx, beforeBalances, afterBalances, performedBy, requestKey }) {
    if (!tx) return Promise.resolve([]);
    const { date, time } = extractDateAndTime(tx.date || tx.createdAt);

    // MESSAGE C — TRANSFER (Single notification per recipient showing both accounts)
    if (tx.type === 'transfer') {
      const srcName = accountDisplayName(tx.accountId);
      const dstName = accountDisplayName(tx.toAccountId);
      const messageBody = buildTransferMessage({
        amount: tx.amount,
        currency: tx.currency || 'IQD',
        exchangeRate: tx.exchangeRate || 1500,
        amountIQD: tx.amountIQD,
        sourceAccount: srcName,
        sourcePreviousBalance: beforeBalances[tx.accountId],
        sourceNewBalance: afterBalances[tx.accountId],
        destinationAccount: dstName,
        destinationPreviousBalance: beforeBalances[tx.toAccountId],
        destinationNewBalance: afterBalances[tx.toAccountId],
        referenceNumber: tx.refNumber,
        transactionMemo: tx.notes,
        transactionDate: date,
        transactionTime: time,
        performedBy
      });
      return dispatchEvent({
        idempotencyKey: requestKey ? `req:${requestKey}` : `tx_create:${tx.id}`,
        eventType: 'money_transfer',
        category: 'transfers',
        matchCategories: ['transfers', 'transactions'],
        messageType: 'MESSAGE_C_TRANSFER',
        transactionRef: tx.id,
        messageBody,
        payloadMeta: { eventKind: 'Created', transactionType: 'transfer', sourceAccount: tx.accountId, destinationAccount: tx.toAccountId },
        performedBy
      });
    }

    const isEquity = isPartnerEquityTransaction(tx);
    const accName = accountDisplayName(tx.accountId);

    // MESSAGE A — INCOME
    if (tx.type === 'income') {
      const messageBody = buildIncomeMessage({
        amount: tx.amount,
        currency: tx.currency || 'IQD',
        exchangeRate: tx.exchangeRate || 1500,
        amountIQD: tx.amountIQD,
        accountName: accName,
        previousBalance: beforeBalances[tx.accountId],
        newBalance: afterBalances[tx.accountId],
        accountingCategory: tx.category,
        associatedPartner: tx.partner,
        referenceNumber: tx.refNumber,
        transactionMemo: tx.notes,
        transactionDate: date,
        transactionTime: time,
        performedBy
      });
      return dispatchEvent({
        idempotencyKey: requestKey ? `req:${requestKey}` : `tx_create:${tx.id}`,
        eventType: isEquity ? 'partner_equity_changed' : 'income_created',
        category: isEquity ? 'partner_equity' : 'transactions',
        matchCategories: isEquity ? ['partner_equity', 'transactions'] : ['transactions'],
        messageType: 'MESSAGE_A_INCOME',
        transactionRef: tx.id,
        messageBody,
        payloadMeta: { eventKind: 'Created', transactionType: 'income', accountId: tx.accountId, partner: tx.partner || '' },
        performedBy
      });
    }

    // MESSAGE B — EXPENSE (or Partner Drawing)
    const isWithdrawal = tx.type === 'withdrawal';
    const messageBody = buildExpenseMessage({
      amount: tx.amount,
      currency: tx.currency || 'IQD',
      exchangeRate: tx.exchangeRate || 1500,
      amountIQD: tx.amountIQD,
      accountName: accName,
      previousBalance: beforeBalances[tx.accountId],
      newBalance: afterBalances[tx.accountId],
      accountingCategory: tx.category,
      associatedPartner: tx.partner,
      referenceNumber: tx.refNumber,
      transactionMemo: tx.notes,
      transactionDate: date,
      transactionTime: time,
      performedBy,
      isWithdrawal
    });

    return dispatchEvent({
      idempotencyKey: requestKey ? `req:${requestKey}` : `tx_create:${tx.id}`,
      eventType: isEquity ? 'partner_equity_changed' : 'expense_created',
      category: isEquity ? 'partner_equity' : 'transactions',
      matchCategories: isEquity ? ['partner_equity', 'transactions'] : ['transactions'],
      messageType: 'MESSAGE_B_EXPENSE',
      transactionRef: tx.id,
      messageBody,
      payloadMeta: { eventKind: 'Created', transactionType: tx.type, accountId: tx.accountId, partner: tx.partner || '' },
      performedBy
    });
  }

  // B: Transaction Updated
  function notifyTransactionUpdated({ oldTx, newTx, beforeBalances, afterBalances, performedBy, requestKey }) {
    if (!oldTx || !newTx) return Promise.resolve([]);
    const diffs = [];
    if (Number(oldTx.amount) !== Number(newTx.amount) || (oldTx.currency || 'IQD') !== (newTx.currency || 'IQD')) {
      diffs.push(`• Amount: ${formatNumber(oldTx.amount, oldTx.currency)} ${oldTx.currency || 'IQD'} → ${formatNumber(newTx.amount, newTx.currency)} ${newTx.currency || 'IQD'}`);
    }
    if (oldTx.type !== newTx.type) {
      diffs.push(`• Type: ${oldTx.type} → ${newTx.type}`);
    }
    if (oldTx.accountId !== newTx.accountId) {
      diffs.push(`• Source Account: ${accountDisplayName(oldTx.accountId)} → ${accountDisplayName(newTx.accountId)}`);
    }
    if ((oldTx.toAccountId || '') !== (newTx.toAccountId || '')) {
      diffs.push(`• Destination Account: ${accountDisplayName(oldTx.toAccountId)} → ${accountDisplayName(newTx.toAccountId)}`);
    }
    if ((oldTx.category || '') !== (newTx.category || '')) {
      diffs.push(`• Category: ${oldTx.category || '—'} → ${newTx.category || '—'}`);
    }
    if ((oldTx.partner || '') !== (newTx.partner || '')) {
      diffs.push(`• Partner: ${oldTx.partner || '—'} → ${newTx.partner || '—'}`);
    }
    if ((oldTx.date || '') !== (newTx.date || '')) {
      diffs.push(`• Date: ${oldTx.date || '—'} → ${newTx.date || '—'}`);
    }
    if ((oldTx.notes || '') !== (newTx.notes || '')) {
      diffs.push(`• Notes: "${formatNote(oldTx.notes)}" → "${formatNote(newTx.notes)}"`);
    }

    // Add committed balance change summary for all affected accounts
    const affectedAccounts = Array.from(new Set([oldTx.accountId, oldTx.toAccountId, newTx.accountId, newTx.toAccountId].filter(Boolean)));
    affectedAccounts.forEach(acc => {
      const b = Number(beforeBalances[acc] || 0);
      const a = Number(afterBalances[acc] || 0);
      if (b !== a) {
        diffs.push(`• ${accountDisplayName(acc)} Balance: ${formatNumber(b)} IQD → ${formatNumber(a)} IQD`);
      }
    });

    if (diffs.length === 0) {
      diffs.push('• Metadata refreshed (no financial field changes)');
    }

    const { date, time } = extractDateAndTime(new Date().toISOString());
    const messageBody = buildMessageB({
      transactionId: newTx.id,
      transactionType: txTypeLabel(newTx),
      oldAmount: oldTx.amount,
      oldCurrency: oldTx.currency || 'IQD',
      newAmount: newTx.amount,
      newCurrency: newTx.currency || 'IQD',
      changedFields: diffs.join('\n'),
      associatedPartner: newTx.partner,
      referenceNumber: newTx.refNumber,
      transactionNote: newTx.notes,
      performedBy,
      date,
      time
    });

    const isEquity = isPartnerEquityTransaction(oldTx) || isPartnerEquityTransaction(newTx);
    const isTransfer = oldTx.type === 'transfer' || newTx.type === 'transfer';
    const matchCategories = ['updates'];
    if (isEquity) matchCategories.push('partner_equity');
    if (isTransfer) matchCategories.push('transfers');

    const diffHash = crypto.createHash('sha1').update(diffs.join('|')).digest('hex').slice(0, 10);
    return dispatchEvent({
      idempotencyKey: requestKey ? `req:${requestKey}` : `tx_update:${newTx.id}:${diffHash}:${Math.floor(Date.now() / 5000)}`,
      eventType: 'transaction_updated',
      category: 'updates',
      matchCategories,
      messageType: 'TRANSACTION_UPDATED',
      transactionRef: newTx.id,
      messageBody,
      payloadMeta: { eventKind: 'Updated', changesCount: diffs.length },
      performedBy
    });
  }

  // C: Transaction Reversed / Deleted
  function notifyTransactionDeleted({ oldTx, beforeBalances, afterBalances, performedBy, requestKey }) {
    if (!oldTx) return Promise.resolve([]);
    const { date, time } = extractDateAndTime(new Date().toISOString());

    const isTransfer = oldTx.type === 'transfer';
    const accName = isTransfer
      ? `${accountDisplayName(oldTx.accountId)} → ${accountDisplayName(oldTx.toAccountId)}`
      : accountDisplayName(oldTx.accountId);

    const prevBal = isTransfer
      ? `${accountDisplayName(oldTx.accountId)}: ${formatNumber(beforeBalances[oldTx.accountId])} IQD | ${accountDisplayName(oldTx.toAccountId)}: ${formatNumber(beforeBalances[oldTx.toAccountId])} IQD`
      : `${formatNumber(beforeBalances[oldTx.accountId])} IQD`;
    const newBal = isTransfer
      ? `${accountDisplayName(oldTx.accountId)}: ${formatNumber(afterBalances[oldTx.accountId])} IQD | ${accountDisplayName(oldTx.toAccountId)}: ${formatNumber(afterBalances[oldTx.toAccountId])} IQD`
      : `${formatNumber(afterBalances[oldTx.accountId])} IQD`;

    const messageBody = buildMessageE({
      transactionId: oldTx.id,
      transactionType: txTypeLabel(oldTx),
      amount: oldTx.amount,
      currency: oldTx.currency || 'IQD',
      accountName: accName,
      sourceAccount: isTransfer ? accountDisplayName(oldTx.accountId) : null,
      destinationAccount: isTransfer ? accountDisplayName(oldTx.toAccountId) : null,
      previousBalance: prevBal,
      newBalance: newBal,
      associatedPartner: oldTx.partner,
      referenceNumber: oldTx.refNumber,
      transactionNote: oldTx.notes,
      performedBy,
      date,
      time
    });

    const isEquity = isPartnerEquityTransaction(oldTx);
    const matchCategories = ['reversals'];
    if (isEquity) matchCategories.push('partner_equity');
    if (isTransfer) matchCategories.push('transfers');

    return dispatchEvent({
      idempotencyKey: requestKey ? `req:${requestKey}` : `tx_delete:${oldTx.id}`,
      eventType: 'transaction_reversed',
      category: 'reversals',
      matchCategories,
      messageType: 'TRANSACTION_REVERSED',
      transactionRef: oldTx.id,
      messageBody,
      payloadMeta: { eventKind: 'Reversed', originalType: oldTx.type },
      performedBy
    });
  }

  // Loan & Repayment Lifecycle Notifications (respects 7 independent admin switches in whatsapp_config.loan_notif_prefs)
  function notifyLoanEvent({
    action,
    loan,
    repayment,
    oldLoan,
    oldRepayment,
    beforeBalances,
    afterBalances,
    partnerSummary,
    performedBy,
    requestKey
  }) {
    if (!loan) return Promise.resolve([]);
    const prefs = normalizeLoanNotifPrefs(getRawConfig().loan_notif_prefs);
    const curr = loan.currency === 'USD' ? 'USD' : 'IQD';
    const partnerName = (loan.personName && String(loan.personName).trim())
      ? String(loan.personName).trim()
      : (loan.partner || 'Unknown');

    const getCommittedReps = (loanId) => {
      try {
        return sqlite.prepare('SELECT amount, currency, exchange_rate FROM loan_repayments WHERE loan_id = ?').all(loanId);
      } catch (_) {
        return [];
      }
    };

    // ------------------------------------------------------------------
    // 1. NEW LOAN (borrowed & given)
    // ------------------------------------------------------------------
    if (action === 'created') {
      if (!prefs.newLoan) return Promise.resolve([]);
      const { date, time } = extractDateAndTime(loan.date || loan.createdAt);
      const messageBody = buildNewLoanAlertMessage({ loan, partnerName, performedBy, date, time });
      const isBorrowed = loan.direction !== 'given';
      return dispatchEvent({
        idempotencyKey: requestKey ? `req:${requestKey}` : `loan_created:${loan.id}`,
        eventType: isBorrowed ? 'partner_loan_taken' : 'partner_loan_given',
        category: 'loans',
        matchCategories: ['loans'],
        messageType: isBorrowed ? 'LOAN_NEW_BORROWED' : 'LOAN_NEW_GIVEN',
        transactionRef: loan.id,
        messageBody,
        payloadMeta: { loanId: loan.id, txId: loan.txId || '', partnerName, direction: loan.direction, currency: curr },
        performedBy
      });
    }

    // ------------------------------------------------------------------
    // 2. LOAN REPAYMENT — DISTINCT PARTIAL vs FULL (never sends both!)
    // ------------------------------------------------------------------
    if (action === 'repaid' && repayment) {
      const committedReps = getCommittedReps(loan.id);
      const progress = computeLoanRepaymentProgress(loan, committedReps);
      const previousOutstanding = oldLoan && oldLoan.remainingAmount !== undefined
        ? Number(oldLoan.remainingAmount)
        : Math.max(progress.remaining, progress.remaining + Number(repayment.amount || 0));
      const { date, time } = extractDateAndTime(repayment.date || repayment.createdAt);

      if (progress.isFullyRepaid) {
        if (!prefs.fullRepayment) return Promise.resolve([]);
        const messageBody = buildFullRepaymentAlertMessage({ loan, repayment, partnerName, progress, performedBy, date, time });
        return dispatchEvent({
          idempotencyKey: requestKey ? `req:${requestKey}` : `loan_full_repay:${repayment.id}`,
          eventType: 'loan_fully_repaid',
          category: 'loans',
          matchCategories: ['loans'],
          messageType: 'LOAN_FULL_REPAYMENT',
          transactionRef: `${loan.id} / ${repayment.id}`,
          messageBody,
          payloadMeta: { loanId: loan.id, repaymentId: repayment.id, txId: repayment.txId || '', partnerName, direction: loan.direction, status: 'paid' },
          performedBy
        });
      }

      if (!prefs.partialRepayment) return Promise.resolve([]);
      const messageBody = buildPartialRepaymentAlertMessage({ loan, repayment, partnerName, previousOutstanding, progress, performedBy, date, time });
      return dispatchEvent({
        idempotencyKey: requestKey ? `req:${requestKey}` : `loan_partial_repay:${repayment.id}`,
        eventType: 'loan_partial_repayment',
        category: 'loans',
        matchCategories: ['loans'],
        messageType: 'LOAN_PARTIAL_REPAYMENT',
        transactionRef: `${loan.id} / ${repayment.id}`,
        messageBody,
        payloadMeta: { loanId: loan.id, repaymentId: repayment.id, txId: repayment.txId || '', partnerName, direction: loan.direction, progressPct: progress.progressPct },
        performedBy
      });
    }

    // ------------------------------------------------------------------
    // 3. LOAN EDITED (skip if no actual field changed)
    // ------------------------------------------------------------------
    if (action === 'updated') {
      if (!prefs.loanEdit) return Promise.resolve([]);
      const changes = oldLoan ? diffRecordFields(oldLoan, loan, [
        { key: 'direction', label: 'Direction', fmt: v => v === 'given' ? 'Given Loan' : 'Borrowed Loan' },
        { key: 'personName', label: 'Lender / Borrower' },
        { key: 'partner', label: 'Partner' },
        { key: 'amount', label: 'Amount', norm: v => Number(v || 0).toFixed(2), fmt: (v, r) => formatLoanMoneyShort(v, (r && r.currency) || curr) },
        { key: 'currency', label: 'Currency' },
        { key: 'exchangeRate', label: 'Exchange Rate', norm: v => String(Math.round(Number(v || 0))), fmt: v => `1 USD = ${formatNumber(v, 'IQD')} IQD` },
        { key: 'accountId', label: 'Account', fmt: v => accountDisplayName(v) },
        { key: 'remainingAmount', label: 'Outstanding Balance', norm: v => Number(v || 0).toFixed(2), fmt: (v, r) => formatLoanMoneyShort(v, (r && r.currency) || curr) },
        { key: 'status', label: 'Status' },
        { key: 'date', label: 'Date' },
        { key: 'notes', label: 'Notes' }
      ]) : [{ label: 'Loan Record', prev: '—', next: 'Updated' }];
      if (changes.length === 0) return Promise.resolve([]);

      const { date, time } = extractDateAndTime(new Date().toISOString());
      const messageBody = buildLoanModifiedAlertMessage({
        refId: loan.id,
        title: 'Loan Updated',
        partnerName,
        changes,
        updatedOutstanding: loan.remainingAmount,
        currency: curr,
        performedBy,
        date,
        time
      });
      const sig = changes.map(c => `${c.label}:${c.next}`).join('|');
      return dispatchEvent({
        idempotencyKey: requestKey ? `req:${requestKey}` : `loan_edit:${loan.id}:${sig}:${Math.floor(Date.now() / 5000)}`,
        eventType: 'loan_updated',
        category: 'loans',
        matchCategories: ['loans'],
        messageType: 'LOAN_EDITED',
        transactionRef: loan.id,
        messageBody,
        payloadMeta: { loanId: loan.id, action: 'updated', changedFields: changes.map(c => c.label) },
        performedBy
      });
    }

    // ------------------------------------------------------------------
    // 4. LOAN DELETED
    // ------------------------------------------------------------------
    if (action === 'deleted') {
      if (!prefs.loanDelete) return Promise.resolve([]);
      const { date, time } = extractDateAndTime(new Date().toISOString());
      const txTypeLabel = loan.direction === 'given' ? 'Given Loan' : 'Borrowed Loan';
      const messageBody = buildLoanDeletedAlertMessage({
        refId: loan.id,
        txTypeLabel,
        deletedAmount: loan.amount,
        currency: curr,
        exchangeRate: loan.exchangeRate,
        partnerName,
        resultingOutstanding: 0,
        performedBy,
        date,
        time
      });
      return dispatchEvent({
        idempotencyKey: requestKey ? `req:${requestKey}` : `loan_delete:${loan.id}`,
        eventType: 'loan_deleted',
        category: 'loans',
        matchCategories: ['loans', 'reversals'],
        messageType: 'LOAN_DELETED',
        transactionRef: loan.id,
        messageBody,
        payloadMeta: { loanId: loan.id, action: 'deleted', direction: loan.direction },
        performedBy
      });
    }

    // ------------------------------------------------------------------
    // 5. REPAYMENT EDITED (skip if no actual field changed)
    // ------------------------------------------------------------------
    if (action === 'repayment_updated' && repayment) {
      if (!prefs.repaymentEdit) return Promise.resolve([]);
      const changes = oldRepayment ? diffRecordFields(oldRepayment, repayment, [
        { key: 'amount', label: 'Amount', norm: v => Number(v || 0).toFixed(2), fmt: (v, r) => formatLoanMoneyShort(v, (r && r.currency) || curr) },
        { key: 'currency', label: 'Currency' },
        { key: 'exchangeRate', label: 'Exchange Rate', norm: v => String(Math.round(Number(v || 0))), fmt: v => `1 USD = ${formatNumber(v, 'IQD')} IQD` },
        { key: 'accountId', label: 'Account', fmt: v => accountDisplayName(v) },
        { key: 'date', label: 'Date' },
        { key: 'notes', label: 'Notes' }
      ]) : [{ label: 'Repayment Record', prev: '—', next: 'Updated' }];
      if (changes.length === 0) return Promise.resolve([]);

      const { date, time } = extractDateAndTime(new Date().toISOString());
      const messageBody = buildLoanModifiedAlertMessage({
        refId: `${loan.id} / ${repayment.id}`,
        title: 'Loan Repayment Updated',
        partnerName,
        changes,
        updatedOutstanding: loan.remainingAmount,
        currency: curr,
        performedBy,
        date,
        time
      });
      const sig = changes.map(c => `${c.label}:${c.next}`).join('|');
      return dispatchEvent({
        idempotencyKey: requestKey ? `req:${requestKey}` : `loan_rep_edit:${repayment.id}:${sig}:${Math.floor(Date.now() / 5000)}`,
        eventType: 'loan_repayment_updated',
        category: 'loans',
        matchCategories: ['loans'],
        messageType: 'REPAYMENT_EDITED',
        transactionRef: `${loan.id} / ${repayment.id}`,
        messageBody,
        payloadMeta: { loanId: loan.id, repaymentId: repayment.id, action: 'repayment_updated', changedFields: changes.map(c => c.label) },
        performedBy
      });
    }

    // ------------------------------------------------------------------
    // 6. REPAYMENT DELETED
    // ------------------------------------------------------------------
    if (action === 'repayment_deleted' && repayment) {
      if (!prefs.repaymentDelete) return Promise.resolve([]);
      const { date, time } = extractDateAndTime(new Date().toISOString());
      const repCurr = repayment.currency === 'USD' ? 'USD' : curr;
      const messageBody = buildLoanDeletedAlertMessage({
        refId: `${loan.id} / ${repayment.id}`,
        txTypeLabel: 'Loan Repayment',
        deletedAmount: repayment.amount,
        currency: repCurr,
        exchangeRate: repayment.exchangeRate || loan.exchangeRate,
        partnerName,
        resultingOutstanding: loan.remainingAmount,
        performedBy,
        date,
        time
      });
      return dispatchEvent({
        idempotencyKey: requestKey ? `req:${requestKey}` : `loan_repay_delete:${repayment.id}`,
        eventType: 'loan_repayment_deleted',
        category: 'loans',
        matchCategories: ['loans', 'reversals'],
        messageType: 'REPAYMENT_DELETED',
        transactionRef: `${loan.id} / ${repayment.id}`,
        messageBody,
        payloadMeta: { loanId: loan.id, repaymentId: repayment.id, action: 'repayment_deleted' },
        performedBy
      });
    }

    return Promise.resolve([]);
  }

  // G: Opening Balance Changed (one notification per actually-changed account)
  function notifyOpeningBalancesChanged({ oldOpening, newOpening, beforeBalances, afterBalances, notes, performedBy, requestKey }) {
    const accounts = ['fib', 'cihan', 'qi', 'hyperpost', 'cash'];
    const { date, time } = extractDateAndTime(new Date().toISOString());
    const promises = [];

    for (const acc of accounts) {
      const oldOp = Number((oldOpening && oldOpening[acc]) || 0);
      const newOp = Number((newOpening && newOpening[acc]) || 0);
      if (oldOp === newOp) continue;

      const prevBal = Number((beforeBalances && beforeBalances[acc]) || 0);
      const newBal = Number((afterBalances && afterBalances[acc]) || 0);
      const diff = newBal - prevBal;

      const messageBody = buildMessageC({
        accountName: accountDisplayName(acc),
        previousBalance: prevBal,
        newBalance: newBal,
        difference: diff,
        currency: 'IQD',
        changeReason: `Opening Balance Updated (${formatNumber(oldOp)} → ${formatNumber(newOp)} IQD)`,
        transactionNote: notes,
        performedBy,
        date,
        time
      });

      promises.push(dispatchEvent({
        idempotencyKey: requestKey ? `req:${requestKey}:${acc}` : `ob_change:${acc}:${oldOp}:${newOp}:${Math.floor(Date.now() / 5000)}`,
        eventType: 'opening_balance_changed',
        category: 'opening_balances',
        matchCategories: ['opening_balances'],
        messageType: 'MESSAGE_C',
        transactionRef: `OB-${acc.toUpperCase()}`,
        messageBody,
        payloadMeta: { accountId: acc, oldOpening: oldOp, newOpening: newOp },
        performedBy
      }));
    }

    return Promise.all(promises);
  }

  // I: Other Financial Changes (Exchange Rate, Bulk Clear, System Reset, Backup Restore)
  function notifyOtherFinancialChange({
    eventType,
    refId,
    accountName = 'All Accounts (Consolidated)',
    previousBalance,
    newBalance,
    currency = 'IQD',
    changeReason,
    notes,
    performedBy,
    requestKey
  }) {
    const { date, time } = extractDateAndTime(new Date().toISOString());
    const prev = Number(previousBalance) || 0;
    const next = Number(newBalance) || 0;
    const diff = next - prev;

    const messageBody = buildMessageC({
      accountName,
      previousBalance: prev,
      newBalance: next,
      difference: diff,
      currency,
      changeReason,
      transactionNote: notes,
      performedBy,
      date,
      time
    });

    return dispatchEvent({
      idempotencyKey: requestKey ? `req:${requestKey}` : `${eventType}:${refId || 'sys'}:${prev}:${next}:${Math.floor(Date.now() / 5000)}`,
      eventType,
      category: 'other_financial',
      matchCategories: ['other_financial'],
      messageType: 'MESSAGE_C',
      transactionRef: refId || eventType.toUpperCase(),
      messageBody,
      payloadMeta: { changeReason },
      performedBy
    });
  }

  return {
    ALL_CATEGORIES,
    DEFAULT_SENDER_PHONE,
    DEFAULT_SENDER_E164,
    ACCOUNT_NAMES,
    allowedCategoriesForRole,
    normalizeToE164,
    formatNote,
    getPublicConfig,
    updateConfig,
    startQrConnection,
    testConnection,
    disconnect,
    processPendingQueue,
    runHealthCheck,
    shutdown,
    getRecipients,
    updateRecipient,
    getNotificationHistory,
    retryNotification,
    markProviderDelivered,
    processWebhookStatus,
    notifyTransactionCreated,
    notifyTransactionUpdated,
    notifyTransactionDeleted,
    notifyLoanEvent,
    notifyOpeningBalancesChanged,
    notifyOtherFinancialChange,
    // For automated unit/integration tests without contacting external servers
    _setFetchImpl: (fn) => { httpFetch = fn; },
    _setBaileysLoader: (fn) => { baileysLoader = fn; },
    _getInternalState: () => ({
      hasActiveSock: Boolean(activeSock),
      socketGeneration,
      reconnectAttempts,
      hasReconnectTimer: Boolean(reconnectTimer),
      manualDisconnect: isManualDisconnected(),
      hasEncryptedCreds: hasSavedEncryptedSession(),
      qrStatus: qrState.status
    })
  };
}

module.exports = {
  createWhatsAppService,
  normalizeToE164,
  formatNote,
  ALL_CATEGORIES,
  DEFAULT_SENDER_PHONE,
  DEFAULT_SENDER_E164,
  buildIncomeMessage,
  buildExpenseMessage,
  buildTransferMessage,
  buildLoanGivenMessage,
  buildLoanTakenMessage,
  buildLoanPaybackMessage,
  buildMessageA,
  buildMessageB,
  buildMessageC,
  buildMessageD,
  buildMessageE
};
