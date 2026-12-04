const crypto = require('crypto');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const DeviceSession = require('../models/DeviceSession');
const TransferReview = require('../models/TransferReview');
const SupportTicket = require('../models/SupportTicket');
const InternationalTransfer = require('../models/InternationalTransfer');
const Passkey = require('../models/Passkey');
const { money, fmtMoney } = require('../utils/finance');
const { recordAdminAction } = require('../services/auditService');
const { createAccountNumber } = require('../config/database');
const adminController = require('./adminController');

const DAY = 86400000;
const LARGE = Math.max(100, Math.round((Number(process.env.ALERT_LARGE_TRANSFER) || 50000) * 100));
const OUT_KINDS = ['transfer_out', 'international_out', 'card_purchase', 'bill_payment'];

function startOfDay(offset = 0) { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() + offset * DAY); }
function csvCell(value) {
  let text = value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return `"${text.replace(/"/g, '""')}"`;
}
function sendCsv(res, name, header, rows) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send('﻿' + [header.map(csvCell).join(',')].concat(rows.map(r => r.map(csvCell).join(','))).join('\r\n'));
}

async function buildAlerts() {
  const since = new Date(Date.now() - 7 * DAY);
  const alerts = [];
  const accountOwner = async ids => {
    const accts = await Account.find({ _id: { $in: ids } }).select('userId accountNumber').lean();
    const users = await User.find({ _id: { $in: accts.map(a => a.userId) } }).select('name email').lean();
    const um = new Map(users.map(u => [String(u._id), u]));
    return new Map(accts.map(a => [String(a._id), { user: um.get(String(a.userId)), number: a.accountNumber, userId: String(a.userId) }]));
  };
  const big = await LedgerEntry.find({ kind: { $in: ['transfer_out', 'international_out'] }, amountCents: { $gte: LARGE }, createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(10).lean();
  const bigMap = await accountOwner(big.map(b => b.accountId));
  for (const b of big) {
    const o = bigMap.get(String(b.accountId));
    alerts.push({ level: 'high', type: 'large_transfer', title: `Large transfer $${fmtMoney(b.amountCents)}`, detail: `${o?.user?.name || 'Customer'} · ${o?.number || ''} · ${b.description}`, userId: o?.userId, at: b.createdAt });
  }
  const busy = await LedgerEntry.aggregate([
    { $match: { kind: { $in: OUT_KINDS }, createdAt: { $gte: new Date(Date.now() - DAY) } } },
    { $group: { _id: '$accountId', n: { $sum: 1 }, total: { $sum: '$amountCents' } } }, { $match: { n: { $gte: 10 } } }, { $sort: { n: -1 } }, { $limit: 5 }
  ]);
  const busyMap = await accountOwner(busy.map(b => b._id));
  for (const b of busy) {
    const o = busyMap.get(String(b._id));
    alerts.push({ level: 'medium', type: 'rapid_activity', title: `${b.n} outgoing payments in 24 hours`, detail: `${o?.user?.name || 'Customer'} · total $${fmtMoney(b.total)}`, userId: o?.userId, at: new Date() });
  }
  const pin = await User.find({ role: 'customer', closedAt: null, $or: [{ txPinFailed: { $gte: 3 } }, { txPinLockedUntil: { $gt: new Date() } }] }).select('name email txPinFailed txPinLockedUntil').limit(10).lean();
  for (const u of pin) alerts.push({ level: 'medium', type: 'pin_failures', title: u.txPinLockedUntil && u.txPinLockedUntil > new Date() ? 'Transaction PIN locked' : `${u.txPinFailed} wrong PIN attempts`, detail: `${u.name} · ${u.email}`, userId: String(u._id), at: u.txPinLockedUntil || new Date() });
  const devices = await DeviceSession.aggregate([{ $match: { createdAt: { $gte: new Date(Date.now() - DAY) } } }, { $group: { _id: '$userId', n: { $addToSet: '$label' } } }, { $match: { 'n.2': { $exists: true } } }, { $limit: 5 }]);
  const dUsers = await User.find({ _id: { $in: devices.map(d => d._id) } }).select('name email').lean();
  for (const u of dUsers) alerts.push({ level: 'medium', type: 'many_devices', title: 'Sign-ins from 3+ different devices today', detail: `${u.name} · ${u.email}`, userId: String(u._id), at: new Date() });
  const held = await User.find({ role: 'customer', closedAt: null, tags: 'watch' }).select('name email').limit(10).lean();
  for (const u of held) alerts.push({ level: 'info', type: 'watchlist', title: 'On watchlist', detail: `${u.name} · ${u.email}`, userId: String(u._id), at: new Date() });
  const order = { high: 0, medium: 1, info: 2 };
  return alerts.sort((a, b) => order[a.level] - order[b.level] || new Date(b.at) - new Date(a.at));
}

async function dashboard(req, res) {
  const today = startOfDay();
  const [customers, verified, signupsToday, frozen, balanceAgg, pendingReviews, openTickets, intlPending, todayAgg, daily, signupsDaily, alerts] = await Promise.all([
    User.countDocuments({ role: 'customer', closedAt: null }),
    User.countDocuments({ role: 'customer', closedAt: null, verified: true }),
    User.countDocuments({ role: 'customer', createdAt: { $gte: today } }),
    Account.countDocuments({ status: 'frozen' }),
    Account.aggregate([{ $match: { status: { $ne: 'closed' } } }, { $group: { _id: null, total: { $sum: '$balanceCents' } } }]),
    TransferReview.countDocuments({ status: 'pending' }),
    SupportTicket.countDocuments({ status: { $ne: 'resolved' } }),
    InternationalTransfer.countDocuments({ status: { $in: ['pending', 'processing', 'review'] } }).catch(() => 0),
    LedgerEntry.aggregate([{ $match: { kind: 'transfer_out', createdAt: { $gte: today } } }, { $group: { _id: null, n: { $sum: 1 }, total: { $sum: '$amountCents' } } }]),
    LedgerEntry.aggregate([{ $match: { kind: 'transfer_out', createdAt: { $gte: startOfDay(-6) } } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, n: { $sum: 1 }, total: { $sum: '$amountCents' } } }]),
    User.aggregate([{ $match: { role: 'customer', createdAt: { $gte: startOfDay(-6) } } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, n: { $sum: 1 } } }]),
    buildAlerts()
  ]);
  const dm = new Map(daily.map(d => [d._id, d])), sm = new Map(signupsDaily.map(d => [d._id, d]));
  const series = [];
  for (let i = 6; i >= 0; i--) {
    const key = startOfDay(-i).toISOString().slice(0, 10);
    series.push({ day: key, transfers: dm.get(key)?.n || 0, volume: money(dm.get(key)?.total || 0), signups: sm.get(key)?.n || 0 });
  }
  res.json({
    stats: {
      customers, verified, signupsToday, frozenAccounts: frozen,
      totalBalances: money(balanceAgg[0]?.total || 0),
      transfersToday: todayAgg[0]?.n || 0, volumeToday: money(todayAgg[0]?.total || 0),
      pendingReviews, openTickets, intlPending
    },
    series, alerts: alerts.slice(0, 12), alertCount: alerts.length,
    health: {
      uptimeMinutes: Math.round(process.uptime() / 60),
      database: mongoose.connection.readyState === 1 ? 'connected' : 'down',
      email: process.env.BREVO_API_KEY ? 'Brevo API' : (process.env.SMTP_HOST || process.env.MAIL_FROM) ? 'SMTP' : 'not configured',
      environment: process.env.NODE_ENV || 'development'
    }
  });
}

async function alertsList(req, res) { res.json({ alerts: await buildAlerts() }); }

async function customerProfile(req, res) {
  const user = await User.findOne({ _id: req.params.id, role: 'customer' }).lean();
  if (!user) return res.status(404).json({ error: 'Customer not found.' });
  const accounts = await Account.find({ userId: user._id }).lean();
  const ids = accounts.map(a => a._id);
  const [recent, count, devices, passkeys, reviews, tickets, volume] = await Promise.all([
    ids.length ? LedgerEntry.find({ accountId: { $in: ids } }).sort({ createdAt: -1 }).limit(15).lean() : [],
    ids.length ? LedgerEntry.countDocuments({ accountId: { $in: ids } }) : 0,
    DeviceSession.find({ userId: user._id }).sort({ lastSeenAt: -1 }).limit(5).lean(),
    Passkey.countDocuments({ userId: user._id }),
    TransferReview.countDocuments({ userId: user._id, status: 'pending' }),
    SupportTicket.countDocuments({ userId: user._id, status: { $ne: 'resolved' } }),
    ids.length ? LedgerEntry.aggregate([{ $match: { accountId: { $in: ids } } }, { $group: { _id: '$kind', total: { $sum: '$amountCents' }, n: { $sum: 1 } } }]) : []
  ]);
  const byKind = Object.fromEntries(volume.map(v => [v._id, v]));
  const o = user.onboarding || {};
  res.json({
    profile: {
      id: String(user._id), name: user.name, email: user.email, verified: user.verified, createdAt: user.createdAt, tags: user.tags || [], isDemo: Boolean(user.isDemo),
      phone: o.phone || '', country: o.countryOfResidence || '', city: o.city || '', address: o.streetAddress || '', occupation: o.employmentStatus || '', purpose: o.accountPurpose || '',
      security: { pinSet: Boolean(user.txPinHash), totp: Boolean(user.totpEnabled), passkeys },
      limits: { daily: money(user.dailyTransferLimitCents || require('../utils/finance').DEFAULT_DAILY_LIMIT_CENTS), perTransfer: user.perTransferLimitCents ? money(user.perTransferLimitCents) : null, review: user.transferReviewThresholdCents ? money(user.transferReviewThresholdCents) : null },
      totals: { transactions: count, moneyIn: money((byKind.funding?.total || 0) + (byKind.transfer_in?.total || 0)), moneyOut: money((byKind.transfer_out?.total || 0) + (byKind.international_out?.total || 0) + (byKind.bill_payment?.total || 0)) },
      pendingReviews: reviews, openTickets: tickets
    },
    accounts: accounts.map(a => ({ id: String(a._id), accountNumber: a.accountNumber, accountType: a.accountType, nickname: a.nickname, status: a.status, balance: money(a.balanceCents) })),
    devices: devices.map(d => ({ label: d.label, lastSeenAt: d.lastSeenAt })),
    recent: recent.map(e => ({ id: String(e._id), kind: e.kind, amount: money(e.amountCents), description: e.description, counterparty: e.counterpartyName || '', createdAt: e.createdAt })),
    notes: (user.adminNotes || []).slice().reverse().map(n => ({ id: String(n._id), text: n.text, by: n.by, at: n.at }))
  });
}

async function addNote(req, res) {
  const text = String(req.body.text || '').trim().slice(0, 500);
  if (text.length < 2) return res.status(400).json({ error: 'Write a note first.' });
  const user = await User.findOne({ _id: req.params.id, role: 'customer' });
  if (!user) return res.status(404).json({ error: 'Customer not found.' });
  if ((user.adminNotes || []).length >= 50) user.adminNotes.shift();
  const me = await User.findById(req.session.user.id).select('email').lean();
  user.adminNotes.push({ text, by: me?.email || 'admin', at: new Date() });
  await user.save();
  await recordAdminAction(req, 'add_customer_note', user._id, { customer: user.email, note: text.slice(0, 80) });
  res.json({ message: 'Note added.' });
}

async function setTags(req, res) {
  const allowed = ['vip', 'watch', 'business', 'new', 'review'];
  const tags = [...new Set((Array.isArray(req.body.tags) ? req.body.tags : []).map(t => String(t).toLowerCase().trim()).filter(t => allowed.includes(t)))];
  const user = await User.findOneAndUpdate({ _id: req.params.id, role: 'customer' }, { tags }, { new: true });
  if (!user) return res.status(404).json({ error: 'Customer not found.' });
  await recordAdminAction(req, 'set_customer_tags', user._id, { customer: user.email, tags: tags.join(', ') || 'none' });
  res.json({ message: 'Tags saved.', tags });
}

function dateRange(q) {
  const f = {};
  const from = q.from ? new Date(String(q.from)) : null, to = q.to ? new Date(String(q.to)) : null;
  if (from && !Number.isNaN(from.getTime())) f.$gte = from;
  if (to && !Number.isNaN(to.getTime())) { to.setUTCHours(23, 59, 59, 999); f.$lte = to; }
  return Object.keys(f).length ? f : null;
}

async function exportCustomers(req, res) {
  const filter = { role: 'customer' };
  const r = dateRange(req.query); if (r) filter.createdAt = r;
  const users = await User.find(filter).sort({ createdAt: -1 }).limit(20000).lean();
  const accts = await Account.find({ userId: { $in: users.map(u => u._id) } }).lean();
  const byUser = new Map(); accts.forEach(a => { const k = String(a.userId); byUser.set(k, (byUser.get(k) || []).concat(a)); });
  const rows = users.map(u => { const a = byUser.get(String(u._id)) || []; return [u.name, u.email, u.verified ? 'yes' : 'no', u.closedAt ? 'closed' : 'open', (u.tags || []).join(' '), a.map(x => x.accountNumber).join(' '), money(a.reduce((s, x) => s + (x.balanceCents || 0), 0)), new Date(u.createdAt).toISOString()]; });
  await recordAdminAction(req, 'export_customers', 'all', { rows: rows.length });
  sendCsv(res, 'harborline-customers.csv', ['Name', 'Email', 'Verified', 'State', 'Tags', 'Accounts', 'Total balance', 'Joined (UTC)'], rows);
}

async function exportTransactions(req, res) {
  const filter = {};
  const r = dateRange(req.query); if (r) filter.createdAt = r;
  const entries = await LedgerEntry.find(filter).sort({ createdAt: -1 }).limit(20000).lean();
  const accts = await Account.find({ _id: { $in: [...new Set(entries.map(e => String(e.accountId)))] } }).select('accountNumber').lean();
  const am = new Map(accts.map(a => [String(a._id), a.accountNumber]));
  const rows = entries.map(e => [new Date(e.createdAt).toISOString(), am.get(String(e.accountId)) || '', e.kind, money(e.amountCents), money(e.balanceAfterCents), e.counterpartyName || '', e.description, e.category, e.transferGroup]);
  await recordAdminAction(req, 'export_transactions', 'all', { rows: rows.length });
  sendCsv(res, 'harborline-transactions.csv', ['Time (UTC)', 'Account', 'Type', 'Amount', 'Balance after', 'Counterparty', 'Description', 'Category', 'Reference'], rows);
}

// Bulk funding: lines of "email-or-account, amount, memo". Reuses the single funding logic row by row.
async function bulkFund(req, res) {
  const lines = String(req.body.rows || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 51);
  if (!lines.length) return res.status(400).json({ error: 'Paste at least one line: email or account number, amount, memo.' });
  if (lines.length > 50) return res.status(400).json({ error: 'Bulk funding is limited to 50 lines at a time.' });
  const results = [];
  for (const line of lines) {
    const [target, amountRaw, ...memoParts] = line.split(',').map(x => x.trim());
    const sub = Object.create(req);
    sub.body = { amount: String(amountRaw || '').replace(/[^0-9.]/g, ''), memo: memoParts.join(', ') || 'Funds added by administrator', reason: req.auditReason };
    if (/^\d{10}$/.test(target || '')) sub.body.accountNumber = target; else sub.body.email = target;
    let status = 200, body = {};
    const fake = { status(c) { status = c; return this; }, json(b) { body = b; return this; } };
    try { await adminController.fundAccount(sub, fake); } catch (error) { status = 500; body = { error: error.message }; }
    results.push({ line, ok: status < 400, message: body.message || body.error || '' });
  }
  res.json({ message: `${results.filter(r => r.ok).length} of ${results.length} funded.`, results });
}

const DEMO_NAMES = ['Amara Nwosu', 'Tunde Bakare', 'Chioma Eze', 'Ibrahim Sule', 'Zainab Yusuf', 'Kelechi Obi', 'Funke Adeyemi', 'Emeka Okafor'];
const DEMO_ITEMS = [['Food & drink', ['Chicken Republic', 'Shoprite groceries', 'Cafe Neo', 'Domino’s Pizza']], ['Home & bills', ['Electricity token', 'Internet subscription', 'Water bill', 'Rent contribution']], ['Shopping', ['Jumia order', 'Zara purchase', 'Phone accessories']], ['Transport', ['Bolt ride', 'Uber trip', 'Fuel station']], ['Health', ['Pharmacy', 'Clinic visit']], ['Other', ['Gift', 'Church donation']]];

async function createDemo(req, res) {
  const count = await User.countDocuments({ isDemo: true });
  if (count >= 10) return res.status(400).json({ error: 'You already have 10 demo customers. Remove them first.' });
  const name = DEMO_NAMES[Math.floor(Math.random() * DEMO_NAMES.length)];
  const tag = crypto.randomInt(1000, 9999);
  const email = `demo.${name.split(' ')[0].toLowerCase()}${tag}@harborline.demo`;
  const password = 'Demo-' + crypto.randomBytes(5).toString('hex') + '!A1';
  const user = await User.create({ name, email, passwordHash: await bcrypt.hash(password, 10), role: 'customer', verified: true, isDemo: true, tags: ['new'], onboarding: { countryOfResidence: 'Nigeria', city: 'Lagos', employmentStatus: 'Employed', accountPurpose: 'Everyday banking' } });
  const checking = await Account.create({ userId: user._id, accountNumber: await createAccountNumber(), accountType: 'checking', nickname: 'Everyday Checking' });
  const savings = await Account.create({ userId: user._id, accountNumber: await createAccountNumber(), accountType: 'savings', nickname: 'Rainy Day' });
  let balance = 0; const entries = [];
  const add = (daysAgo, kind, amountCents, description, category, counterpartyName) => {
    if (kind === 'funding' || kind === 'transfer_in') balance += amountCents; else { if (amountCents > balance) amountCents = Math.max(100, Math.floor(balance / 2)); if (amountCents > balance) return; balance -= amountCents; }
    entries.push({ transferGroup: crypto.randomUUID(), accountId: checking._id, kind, amountCents, balanceAfterCents: balance, description, category, counterpartyName, createdAt: new Date(Date.now() - daysAgo * DAY - crypto.randomInt(0, 40000000)) });
  };
  for (let m = 3; m >= 0; m--) {
    add(m * 30 + 28, 'funding', crypto.randomInt(250000, 450000) * 100 / 100, 'Salary credit', 'Transfer', 'Employer Ltd');
    for (let i = 0; i < 9; i++) {
      const [category, names] = DEMO_ITEMS[crypto.randomInt(0, DEMO_ITEMS.length)];
      add(m * 30 + crypto.randomInt(1, 27), 'card_purchase', crypto.randomInt(800, 45000), names[crypto.randomInt(0, names.length)], category, '');
    }
    if (m % 2 === 0) add(m * 30 + 10, 'transfer_in', crypto.randomInt(5000, 80000), 'Payment from a friend', 'Transfer', 'Chidi Okoro');
    add(m * 30 + 15, 'transfer_out', crypto.randomInt(10000, 120000), 'Sent to family', 'Transfer', 'Ngozi Eze');
  }
  entries.sort((a, b) => a.createdAt - b.createdAt);
  let run = 0; for (const e of entries) { run += (['funding', 'transfer_in'].includes(e.kind) ? e.amountCents : -e.amountCents); e.balanceAfterCents = Math.max(0, run); }
  if (entries.length) await LedgerEntry.insertMany(entries);
  checking.balanceCents = Math.max(0, run); await checking.save();
  savings.balanceCents = 0; await savings.save();
  await recordAdminAction(req, 'create_demo_customer', user._id, { customer: email, transactions: entries.length });
  res.json({ message: `Demo customer created with ${entries.length} transactions.`, email, password, accountNumber: checking.accountNumber });
}

async function purgeDemo(req, res) {
  const users = await User.find({ isDemo: true }).select('_id').lean();
  const ids = users.map(u => u._id);
  const accounts = await Account.find({ userId: { $in: ids } }).select('_id').lean();
  const accountIds = accounts.map(a => a._id);
  await LedgerEntry.deleteMany({ accountId: { $in: accountIds } });
  for (const name of ['Notification', 'DeviceSession', 'Passkey', 'Beneficiary', 'Card', 'SavingsGoal', 'ScheduledTransfer', 'Budget']) { try { await require('../models/' + name).deleteMany({ userId: { $in: ids } }); } catch (e) { /* model may not exist */ } }
  await Account.deleteMany({ userId: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
  await recordAdminAction(req, 'purge_demo_customers', 'demo', { removed: ids.length });
  res.json({ message: `${ids.length} demo customer${ids.length === 1 ? '' : 's'} removed.` });
}

async function failedLogins(req, res) {
  const LoginAttempt = require('../models/LoginAttempt');
  const since = new Date(Date.now() - DAY);
  const [failed, success, byEmail, byIp] = await Promise.all([
    LoginAttempt.countDocuments({ success: false, createdAt: { $gte: since } }),
    LoginAttempt.countDocuments({ success: true, createdAt: { $gte: since } }),
    LoginAttempt.aggregate([{ $match: { success: false, createdAt: { $gte: since } } }, { $group: { _id: '$email', count: { $sum: 1 }, ips: { $addToSet: '$ip' } } }, { $sort: { count: -1 } }, { $limit: 10 }]),
    LoginAttempt.aggregate([{ $match: { success: false, createdAt: { $gte: since } } }, { $group: { _id: '$ip', count: { $sum: 1 }, emails: { $addToSet: '$email' } } }, { $sort: { count: -1 } }, { $limit: 10 }])
  ]);
  res.json({ totals: { failed24h: failed, success24h: success }, byEmail: byEmail.map(r => ({ email: r._id || 'unknown', count: r.count, ips: r.ips.length })), byIp: byIp.map(r => ({ ip: r._id || 'unknown', count: r.count, emails: r.emails.length })) });
}
async function getFeeSettings(req, res) { res.json({ fees: await require('../services/feeService').getFees(true), savingsApy: require('../services/interestService').apy() }); }
async function setFeeSettings(req, res) {
  const fees = await require('../services/feeService').saveFees(req.body.fees);
  await recordAdminAction(req, 'set_fees', 'fees', fees);
  res.json({ message: 'Transfer fees saved.', fees });
}
async function runInterest(req, res) {
  const r = await require('../services/interestService').creditMonthlyInterest({ limit: 500 });
  await recordAdminAction(req, 'run_interest', r.month, r);
  res.json({ message: 'Interest for ' + r.month + ' credited to ' + r.credited + ' savings account' + (r.credited === 1 ? '' : 's') + '.', ...r });
}
async function backup(req, res) {
  const models = { users: User, accounts: Account, ledger: LedgerEntry, tickets: SupportTicket, international: InternationalTransfer };
  const out = { exportedAt: new Date().toISOString() };
  out.users = await User.find({}).select('-passwordHash -otpHash -otpPrevHashes -txPinHash -totpSecretEnc -totpPendingEnc -backupCodeHashes -pendingChangeHash').lean();
  for (const k of ['accounts', 'ledger', 'tickets', 'international']) out[k] = await models[k].find({}).lean();
  await recordAdminAction(req, 'download_backup', 'backup', { users: out.users.length });
  res.set('Content-Type', 'application/json');
  res.set('Content-Disposition', 'attachment; filename="harborline-backup-' + new Date().toISOString().slice(0, 10) + '.json"');
  res.send(JSON.stringify(out));
}

module.exports = { failedLogins, getFeeSettings, setFeeSettings, runInterest, backup, dashboard, alertsList, customerProfile, addNote, setTags, exportCustomers, exportTransactions, bulkFund, createDemo, purgeDemo };
