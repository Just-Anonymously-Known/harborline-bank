const mongoose = require('mongoose');
const User = require('../models/User');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const LoginAttempt = require('../models/LoginAttempt');
const TransferHold = require('../models/TransferHold');
const SupportTicket = require('../models/SupportTicket');
const Loan = require('../models/Loan');
const ErrorLog = require('../models/ErrorLog');
const MaintenanceNotice = require('../models/MaintenanceNotice');
const { money, fmtMoney } = require('../utils/finance');
const { sendMail, mailer } = require('../services/emailService');
const { recordAdminAction } = require('../services/auditService');
const { cached } = require('../utils/cache');

/* ---- public status page data ---- */
async function status(req, res) {
  const data = await cached('status', 15000, async () => {
    const dbOk = mongoose.connection.readyState === 1;
    let notice = null; try { const n = await MaintenanceNotice.findById('global').lean(); if (n?.active) notice = { title: n.title, message: n.message }; } catch {}
    const comps = [{ name: 'Website', ok: true }, { name: 'Sign-in and accounts', ok: dbOk }, { name: 'Payments', ok: dbOk }, { name: 'Email delivery', ok: Boolean(mailer) }];
    return { ok: comps.every(c => c.ok) && !notice, components: comps, notice, uptimeSeconds: Math.round(process.uptime()), checkedAt: new Date().toISOString() };
  });
  res.set('Cache-Control', 'public, max-age=15').json(data);
}

/* ---- revenue: fees earned, interest paid, loan interest ---- */
async function revenue(req, res) {
  const months = Math.min(12, Math.max(1, Number(req.query.months) || 6));
  const since = new Date(); since.setUTCDate(1); since.setUTCHours(0, 0, 0, 0); since.setUTCMonth(since.getUTCMonth() - (months - 1));
  const rows = await LedgerEntry.aggregate([{ $match: { kind: { $in: ['fee', 'interest'] }, createdAt: { $gte: since } } }, { $group: { _id: { k: '$kind', m: { $dateToString: { format: '%Y-%m', date: '$createdAt' } } }, total: { $sum: '$amountCents' }, n: { $sum: 1 } } }]);
  const loans = await Loan.aggregate([{ $match: { kind: 'loan', status: { $in: ['active', 'paid'] } } }, { $group: { _id: null, principal: { $sum: '$principalCents' }, total: { $sum: '$totalCents' }, paid: { $sum: '$paidCents' }, out: { $sum: '$outstandingCents' } } }]);
  const list = []; for (let i = 0; i < months; i++) { const d = new Date(since); d.setUTCMonth(d.getUTCMonth() + i); list.push(d.toISOString().slice(0, 7)); }
  const pick = (k, m) => rows.find(r => r._id.k === k && r._id.m === m)?.total || 0;
  const series = list.map(m => ({ month: m, fees: money(pick('fee', m)), interestPaid: money(pick('interest', m)) }));
  const feeTotal = rows.filter(r => r._id.k === 'fee').reduce((s, r) => s + r.total, 0), intTotal = rows.filter(r => r._id.k === 'interest').reduce((s, r) => s + r.total, 0);
  const L = loans[0] || { principal: 0, total: 0, paid: 0, out: 0 };
  const loanInterestEarned = L.total ? Math.round(L.paid * (L.total - L.principal) / L.total) : 0;
  res.json({ months, series, totals: { fees: money(feeTotal), interestPaid: money(intTotal), loanInterestEarned: money(loanInterestEarned), net: money(feeTotal + loanInterestEarned - intTotal) , net_negative: feeTotal + loanInterestEarned - intTotal < 0 }, loans: { lent: money(L.principal), outstanding: money(L.out) } });
}

/* ---- live activity feed ---- */
async function activity(req, res) {
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const [big, fails, tickets, loans, holds] = await Promise.all([
    LedgerEntry.find({ createdAt: { $gte: since }, kind: { $in: ['transfer_out', 'international_out', 'loan_disbursement'] }, amountCents: { $gte: 100000 } }).sort({ createdAt: -1 }).limit(15).lean(),
    LoginAttempt.find({ createdAt: { $gte: since }, success: false }).sort({ createdAt: -1 }).limit(15).lean(),
    SupportTicket.find({ createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(10).select('subject priority email createdAt').lean(),
    Loan.find({ createdAt: { $gte: since }, kind: 'loan' }).sort({ createdAt: -1 }).limit(10).select('principalCents status createdAt').lean(),
    TransferHold.find({ createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(10).select('amountCents status reason createdAt').lean()
  ]);
  const items = [
    ...big.map(e => ({ at: e.createdAt, type: 'money', text: 'Large ' + e.kind.replace(/_/g, ' ') + ' of $' + fmtMoney(e.amountCents) })),
    ...fails.map(e => ({ at: e.createdAt, type: 'security', text: 'Failed sign-in for ' + e.email + (e.ip ? ' from ' + e.ip : '') })),
    ...tickets.map(t => ({ at: t.createdAt, type: 'support', text: (t.priority === 'high' ? 'High-priority ticket: ' : 'New ticket: ') + t.subject })),
    ...loans.map(l => ({ at: l.createdAt, type: 'loan', text: 'Loan application of $' + fmtMoney(l.principalCents) + ' (' + l.status + ')' })),
    ...holds.map(h => ({ at: h.createdAt, type: 'security', text: 'Payment held for $' + fmtMoney(h.amountCents) + (h.reason ? ': ' + h.reason : '') }))
  ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 40);
  res.json({ items });
}

/* ---- simple, explainable risk scores (last 7 days) ---- */
const RISK = { failedLogin: 5, hold: 15, noKyc: 10, bigTransfer: 8, dispute: 12 };
function riskScore(f) { return Math.min(100, f.failed * RISK.failedLogin + f.holds * RISK.hold + (f.kyc ? 0 : RISK.noKyc) + f.big * RISK.bigTransfer + f.disputes * RISK.dispute); }
async function risk(req, res) {
  const since = new Date(Date.now() - 7 * 86400000);
  const [fails, holds, disputes] = await Promise.all([
    LoginAttempt.aggregate([{ $match: { createdAt: { $gte: since }, success: false } }, { $group: { _id: '$email', n: { $sum: 1 } } }]),
    TransferHold.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: '$userId', n: { $sum: 1 } } }]),
    SupportTicket.aggregate([{ $match: { createdAt: { $gte: since }, subject: /^Payment dispute/, userId: { $ne: null } } }, { $group: { _id: '$userId', n: { $sum: 1 } } }])
  ]);
  const big = await LedgerEntry.aggregate([{ $match: { createdAt: { $gte: since }, kind: { $in: ['transfer_out', 'international_out'] }, amountCents: { $gte: 100000 } } }, { $lookup: { from: 'accounts', localField: 'accountId', foreignField: '_id', as: 'a' } }, { $unwind: '$a' }, { $group: { _id: '$a.userId', n: { $sum: 1 } } }]);
  const byId = new Map(); const get = id => { const k = String(id); if (!byId.has(k)) byId.set(k, { failed: 0, holds: 0, big: 0, disputes: 0 }); return byId.get(k); };
  holds.forEach(h => get(h._id).holds = h.n); big.forEach(b => get(b._id).big = b.n); disputes.forEach(d => get(d._id).disputes = d.n);
  const emails = fails.map(f => f._id).filter(Boolean);
  const byEmail = await User.find({ email: { $in: emails }, role: 'customer' }).select('_id email').lean();
  byEmail.forEach(u => get(u._id).failed = fails.find(f => f._id === u.email)?.n || 0);
  const ids = [...byId.keys()];
  const users = await User.find({ _id: { $in: ids }, role: 'customer' }).select('name email kycStatus').lean();
  const out = users.map(u => { const f = byId.get(String(u._id)); f.kyc = u.kycStatus === 'approved'; const score = riskScore(f); return { userId: String(u._id), name: u.name, email: u.email, score, level: score >= 60 ? 'high' : score >= 30 ? 'medium' : 'low', reasons: [f.failed && f.failed + ' failed sign-ins', f.holds && f.holds + ' held payments', f.big && f.big + ' large transfers', f.disputes && f.disputes + ' disputes', !f.kyc && 'ID not verified'].filter(Boolean) }; }).filter(x => x.score >= 15).sort((a, b) => b.score - a.score).slice(0, 15);
  res.json({ items: out, weights: RISK });
}

/* ---- customer segments + email campaigns ---- */
const SEGMENTS = { all: 'All customers who agreed to emails', new: 'New (joined in the last 30 days)', inactive: 'Inactive (no activity in 30 days)', rich: 'High balance ($10,000 or more in checking)', borrowers: 'Customers with an active loan', unverified: 'ID not verified yet' };
async function segmentUsers(seg) {
  const base = { role: 'customer', verified: true, emailOptIn: true, isDemo: { $ne: true }, status: { $ne: 'closed' } };
  const day30 = new Date(Date.now() - 30 * 86400000);
  if (seg === 'new') return User.find({ ...base, createdAt: { $gte: day30 } }).select('email name').limit(2000).lean();
  if (seg === 'unverified') return User.find({ ...base, kycStatus: { $ne: 'approved' } }).select('email name').limit(2000).lean();
  if (seg === 'borrowers') { const ids = await Loan.find({ kind: 'loan', status: 'active' }).distinct('userId'); return User.find({ ...base, _id: { $in: ids } }).select('email name').limit(2000).lean(); }
  if (seg === 'rich') { const ids = await Account.find({ accountType: 'checking', balanceCents: { $gte: 1000000 } }).distinct('userId'); return User.find({ ...base, _id: { $in: ids } }).select('email name').limit(2000).lean(); }
  if (seg === 'inactive') { const active = await LedgerEntry.aggregate([{ $match: { createdAt: { $gte: day30 } } }, { $group: { _id: '$accountId' } }, { $limit: 50000 }]); const accts = await Account.find({ _id: { $in: active.map(a => a._id) } }).distinct('userId'); return User.find({ ...base, _id: { $nin: accts }, createdAt: { $lt: day30 } }).select('email name').limit(2000).lean(); }
  return User.find(base).select('email name').limit(2000).lean();
}
async function segments(req, res) {
  const out = []; for (const [k, label] of Object.entries(SEGMENTS)) out.push({ key: k, label, count: (await segmentUsers(k)).length });
  res.json({ segments: out });
}
async function campaign(req, res) {
  const seg = SEGMENTS[req.body.segment] ? req.body.segment : 'all';
  const subject = String(req.body.subject || '').trim().slice(0, 120), message = String(req.body.message || '').trim().slice(0, 5000);
  const users = await segmentUsers(seg);
  if (req.body.preview) return res.json({ count: users.length, segment: SEGMENTS[seg] });
  if (subject.length < 3 || message.length < 3) return res.status(400).json({ error: 'Add a subject and message.' });
  if (!mailer) return res.status(503).json({ error: 'Email is not configured yet.' });
  if (!users.length) return res.status(400).json({ error: 'No customers match this group.' });
  let sent = 0;
  for (const u of users.slice(0, 500)) { try { await sendMail({ to: u.email, subject, text: message + '\n\n— Harborline\nYou get this because you agreed to product emails. Turn them off in Settings.', html: '<p>' + message.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c])).replace(/\n/g, '<br>') + '</p><p style="color:#667">You get this because you agreed to product emails. Turn them off in Settings.</p>' }); sent++; } catch (e) { console.error('campaign mail', e.message); } }
  await recordAdminAction(req, 'campaign_sent', null, { segment: seg, sent, subject });
  res.json({ message: 'Sent to ' + sent + ' of ' + users.length + ' customers.' });
}

/* ---- support queue stats (response times) ---- */
async function supportStats(req, res) {
  const since = new Date(Date.now() - 30 * 86400000);
  const [open, answered, unanswered] = await Promise.all([
    SupportTicket.countDocuments({ status: { $ne: 'resolved' } }),
    SupportTicket.find({ createdAt: { $gte: since }, firstResponseAt: { $ne: null } }).select('createdAt firstResponseAt').lean(),
    SupportTicket.find({ status: { $ne: 'resolved' }, firstResponseAt: null }).select('createdAt priority').lean()
  ]);
  const hrs = answered.map(t => (new Date(t.firstResponseAt) - new Date(t.createdAt)) / 3600000).sort((a, b) => a - b);
  const avg = hrs.length ? hrs.reduce((s, x) => s + x, 0) / hrs.length : null, med = hrs.length ? hrs[Math.floor(hrs.length / 2)] : null;
  const slaHours = n => n.priority === 'high' ? 4 : 24;
  const breached = unanswered.filter(t => (Date.now() - new Date(t.createdAt)) / 3600000 > slaHours(t)).length;
  res.json({ open, unanswered: unanswered.length, breached, avgFirstResponseHours: avg === null ? null : Math.round(avg * 10) / 10, medianFirstResponseHours: med === null ? null : Math.round(med * 10) / 10, sla: { high: 4, normal: 24 } });
}
async function assignTicket(req, res) {
  const t = await SupportTicket.findById(String(req.params.id));
  if (!t) return res.status(404).json({ error: 'Ticket not found.' });
  const me = await User.findById(req.session.user.id).select('email').lean();
  t.assignee = req.body.assignee === '' ? '' : (me?.email || ''); await t.save();
  res.json({ message: t.assignee ? 'Assigned to you.' : 'Unassigned.', assignee: t.assignee });
}

/* ---- error log ---- */
async function errors(req, res) {
  const rows = await ErrorLog.find().sort({ createdAt: -1 }).limit(50).lean();
  res.json({ items: rows.map(e => ({ id: String(e._id), message: e.message, path: e.path, method: e.method, status: e.status, stack: (e.stack || '').split('\n').slice(0, 4).join('\n'), at: e.createdAt })) });
}

/* ---- scheduled report ---- */
async function buildReport(days) {
  const since = new Date(Date.now() - days * 86400000);
  const [newUsers, volume, fees, tickets, pendingLoans, openTix] = await Promise.all([
    User.countDocuments({ role: 'customer', createdAt: { $gte: since }, isDemo: { $ne: true } }),
    LedgerEntry.aggregate([{ $match: { kind: 'transfer_out', createdAt: { $gte: since } } }, { $group: { _id: null, total: { $sum: '$amountCents' }, n: { $sum: 1 } } }]),
    LedgerEntry.aggregate([{ $match: { kind: 'fee', createdAt: { $gte: since } } }, { $group: { _id: null, total: { $sum: '$amountCents' } } }]),
    SupportTicket.countDocuments({ createdAt: { $gte: since } }),
    Loan.countDocuments({ kind: 'loan', status: 'pending' }),
    SupportTicket.countDocuments({ status: { $ne: 'resolved' } })
  ]);
  const v = volume[0] || { total: 0, n: 0 };
  return { days, lines: ['New customers: ' + newUsers, 'Transfers: ' + v.n + ' worth $' + fmtMoney(v.total), 'Fees collected: $' + fmtMoney(fees[0]?.total || 0), 'New support tickets: ' + tickets, 'Open tickets now: ' + openTix, 'Loan applications waiting: ' + pendingLoans] };
}
async function sendReport(days) {
  const owners = await User.find({ role: 'admin', adminRole: 'owner' }).select('email').lean();
  const r = await buildReport(days);
  const title = 'Harborline ' + (days === 1 ? 'daily' : 'weekly') + ' report';
  for (const o of owners) await sendMail({ to: o.email, subject: title, text: title + '\n\n' + r.lines.join('\n'), html: '<h2>' + title + '</h2><ul>' + r.lines.map(l => '<li>' + l + '</li>').join('') + '</ul>' }).catch(e => console.error('report mail', e.message));
  return { sent: owners.length, ...r };
}
async function sendReportNow(req, res) {
  if (!mailer) return res.status(503).json({ error: 'Email is not configured yet.' });
  const r = await sendReport(Number(req.body.days) === 1 ? 1 : 7);
  res.json({ message: 'Report sent to ' + r.sent + ' owner(s).', lines: r.lines });
}
async function reportPreview(req, res) { res.json(await buildReport(Number(req.query.days) === 1 ? 1 : 7)); }
// Runs from the background job: at most once per period (claimed in the database so two servers never both send).
async function runScheduledReport() {
  const mode = String(process.env.REPORT_FREQUENCY || 'weekly').toLowerCase();
  if (mode === 'off' || !mailer) return false;
  const Setting = require('../models/Setting'), period = mode === 'daily' ? 86400000 : 7 * 86400000;
  const row = await Setting.findOne({ key: 'lastReport' }).lean();
  if (row && Date.now() - new Date(row.value).getTime() < period) return false;
  const claim = await Setting.findOneAndUpdate({ key: 'lastReport', ...(row ? { value: row.value } : {}) }, { value: new Date() }, { upsert: !row, new: true }).catch(() => null);
  if (!claim) return false;
  await sendReport(mode === 'daily' ? 1 : 7); return true;
}
module.exports = { status, revenue, activity, risk, riskScore, segments, campaign, supportStats, assignTicket, errors, sendReportNow, reportPreview, runScheduledReport, SEGMENTS };
