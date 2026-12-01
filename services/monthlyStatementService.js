const { PassThrough } = require('stream');
const User = require('../models/User');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const { downloadPdf } = require('../controllers/statementPdfController');
const { sendMail } = require('./emailService');
const { renderEmail } = require('./emailTemplates');
const { appUrl } = require('../utils/origins');

function monthKey(date) { return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`; }

function pdfFor(userId, accountId, start, end) {
  return new Promise((resolve, reject) => {
    const stream = new PassThrough(); const chunks = [];
    stream.on('data', c => chunks.push(c)); stream.on('end', () => resolve(Buffer.concat(chunks))); stream.on('error', reject);
    stream.set = () => stream;
    stream.status = () => ({ json: body => reject(new Error(body?.error || 'Statement failed')) });
    const d = x => x.toISOString().slice(0, 10);
    downloadPdf({ query: { accountId: String(accountId), start: d(start), end: d(end) }, session: { user: { id: String(userId) } } }, stream).catch(reject);
  });
}

// Emails last month's PDF statement to each customer who had activity. Each customer is marked so it is sent once.
async function sendMonthlyStatements({ limit = 100 } = {}) {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0, 23, 59, 59, 999));
  const key = monthKey(start), label = start.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const users = await User.find({ role: 'customer', verified: true, closedAt: null, isDemo: { $ne: true }, transactionAlerts: { $ne: false }, lastStatementMonth: { $ne: key } }).limit(limit);
  let sent = 0, skipped = 0, failed = 0;
  for (const user of users) {
    try {
      const accounts = await Account.find({ userId: user._id, status: { $ne: 'closed' } }).lean();
      const active = [];
      for (const account of accounts) if (await LedgerEntry.exists({ accountId: account._id, createdAt: { $gte: start, $lte: end } })) active.push(account);
      if (!active.length) { user.lastStatementMonth = key; await user.save(); skipped++; continue; }
      const attachments = [];
      for (const account of active) attachments.push({ filename: `harborline-statement-${key}-${account.accountNumber}.pdf`, content: await pdfFor(user._id, account._id, start, end) });
      await sendMail({ to: user.email, subject: `Your Harborline statement for ${label}`, text: `Your ${label} statement is attached.`, html: renderEmail({ title: `Your ${label} statement`, intro: `Hi ${String(user.name).split(' ')[0]}, your statement for ${label} is attached as a PDF.`, rows: active.map(a => [a.accountType === 'savings' ? 'Savings' : 'Checking', a.accountNumber]), ctaLabel: appUrl() ? 'Open my account' : undefined, ctaUrl: appUrl() || undefined }), attachments });
      user.lastStatementMonth = key; await user.save(); sent++;
    } catch (error) { failed++; console.error('[monthly statement]', user.email, error.message); }
  }
  return { month: key, sent, skipped, failed, remaining: Math.max(0, users.length === limit ? 1 : 0) };
}

function startMonthlyStatementJob() {
  if (String(process.env.MONTHLY_STATEMENTS || '').toLowerCase() !== 'on') return;
  const run = () => { if (new Date().getUTCDate() <= 5) sendMonthlyStatements().then(r => console.log('[monthly statements]', JSON.stringify(r))).catch(e => console.error('[monthly statements]', e.message)); };
  setTimeout(run, 60000); setInterval(run, 6 * 3600 * 1000).unref?.();
}

module.exports = { sendMonthlyStatements, startMonthlyStatementJob };
