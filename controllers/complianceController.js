const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const User = require('../models/User');
const { money } = require('../utils/finance');

async function report(req, res) {
  const kind = req.query.report;
  if (kind === 'large') {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const min = Math.max(100, Math.round((Number(req.query.min) || 10000) * 100));
    const since = new Date(Date.now() - days * 86400000);
    const rows = await LedgerEntry.find({ kind: { $in: ['transfer_out', 'international_out'] }, amountCents: { $gte: min }, createdAt: { $gte: since } }).sort({ amountCents: -1 }).limit(200).lean();
    const accts = await Account.find({ _id: { $in: rows.map(r => r.accountId) } }).select('userId accountNumber').lean();
    const users = await User.find({ _id: { $in: accts.map(a => a.userId) } }).select('name email').lean();
    const aMap = new Map(accts.map(a => [String(a._id), a])); const uMap = new Map(users.map(u => [String(u._id), u]));
    return res.json({ title: 'Large transactions', columns: ['Date', 'Customer', 'Email', 'Account', 'Type', 'Amount', 'To / note'], rows: rows.map(r => { const a = aMap.get(String(r.accountId)) || {}; const u = uMap.get(String(a.userId)) || {}; return [new Date(r.createdAt).toISOString().slice(0, 16).replace('T', ' '), u.name || '', u.email || '', a.accountNumber || '', r.kind.replace('_', ' '), money(r.amountCents), r.counterpartyName || r.description || '']; }) });
  }
  if (kind === 'dormant') {
    const days = Math.min(730, Math.max(30, Number(req.query.days) || 90));
    const cutoff = new Date(Date.now() - days * 86400000);
    const accts = await Account.find({ status: 'active', balanceCents: { $gt: 0 }, createdAt: { $lt: cutoff } }).limit(1000).lean();
    const last = await LedgerEntry.aggregate([{ $match: { accountId: { $in: accts.map(a => a._id) } } }, { $group: { _id: '$accountId', at: { $max: '$createdAt' } } }]);
    const lMap = new Map(last.map(l => [String(l._id), l.at]));
    const dormant = accts.filter(a => (lMap.get(String(a._id)) || a.createdAt) < cutoff);
    const users = await User.find({ _id: { $in: dormant.map(a => a.userId) } }).select('name email').lean();
    const uMap = new Map(users.map(u => [String(u._id), u]));
    return res.json({ title: 'Dormant accounts (' + days + '+ days)', columns: ['Customer', 'Email', 'Account', 'Type', 'Balance', 'Last activity'], rows: dormant.slice(0, 300).map(a => { const u = uMap.get(String(a.userId)) || {}; const at = lMap.get(String(a._id)) || a.createdAt; return [u.name || '', u.email || '', a.accountNumber, a.accountType, money(a.balanceCents), new Date(at).toISOString().slice(0, 10)]; }) });
  }
  res.status(400).json({ error: 'Choose a report.' });
}
module.exports = { report };
