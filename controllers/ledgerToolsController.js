const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const TxNote = require('../models/TxNote');
const User = require('../models/User');
const { money } = require('../utils/finance');

const myAccountIds = uid => Account.find({ $or: [{ userId: uid }, { jointUserIds: uid }] }).distinct('_id');
const cleanTags = t => [...new Set((Array.isArray(t) ? t : String(t || '').split(',')).map(x => String(x).trim().replace(/[<>&"']/g, '').slice(0, 20)).filter(Boolean))].slice(0, 5);

async function listNotes(req, res) {
  const rows = await TxNote.find({ userId: req.session.user.id }).sort({ updatedAt: -1 }).limit(2000).lean();
  res.json({ notes: Object.fromEntries(rows.map(r => [String(r.entryId), { note: r.note, tags: r.tags }])) });
}
async function saveNote(req, res) {
  const uid = req.session.user.id, id = String(req.params.entryId);
  if (!/^[a-f0-9]{24}$/.test(id)) return res.status(400).json({ error: 'That request was not valid.' });
  const entry = await LedgerEntry.findById(id).select('accountId').lean();
  if (!entry || !(await myAccountIds(uid)).some(a => String(a) === String(entry.accountId))) return res.status(404).json({ error: 'Transaction not found.' });
  const note = String(req.body.note || '').trim().slice(0, 300), tags = cleanTags(req.body.tags);
  if (!note && !tags.length) { await TxNote.deleteOne({ userId: uid, entryId: id }); return res.json({ message: 'Note removed.', note: '', tags: [] }); }
  await TxNote.findOneAndUpdate({ userId: uid, entryId: id }, { $set: { note, tags } }, { upsert: true });
  res.json({ message: 'Saved.', note, tags });
}
const xml = s => String(s ?? '').replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
// Excel opens this "SpreadsheetML" file directly (.xls). Text cells that start with = + - @ are prefixed so they can never run as formulas.
function cell(v, num) { if (num) return '<Cell><Data ss:Type="Number">' + xml(v) + '</Data></Cell>'; let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '<Cell><Data ss:Type="String">' + xml(s) + '</Data></Cell>'; }
async function exportExcel(req, res) {
  const uid = req.session.user.id, ids = await myAccountIds(uid);
  const q = { accountId: { $in: ids } };
  const from = req.query.from ? new Date(req.query.from) : null, to = req.query.to ? new Date(req.query.to) : null;
  if ((from && isNaN(from)) || (to && isNaN(to))) return res.status(400).json({ error: 'Choose valid dates.' });
  if (from || to) { q.createdAt = {}; if (from) q.createdAt.$gte = from; if (to) { to.setUTCHours(23, 59, 59, 999); q.createdAt.$lte = to; } }
  const rows = await LedgerEntry.find(q).sort({ createdAt: -1 }).limit(5000).lean();
  const notes = new Map((await TxNote.find({ userId: uid, entryId: { $in: rows.map(r => r._id) } }).lean()).map(n => [String(n.entryId), n]));
  const IN = new Set(['funding', 'transfer_in', 'goal_withdrawal', 'international_refund', 'loan_disbursement', 'deposit_return', 'fx_convert_in', 'voucher_redeem']);
  const head = ['Date', 'Type', 'Description', 'Counterparty', 'Category', 'In', 'Out', 'Balance after', 'Note', 'Tags'];
  const body = rows.map(r => { const n = notes.get(String(r._id)); const inn = IN.has(r.kind); return '<Row>' + cell(new Date(r.createdAt).toISOString().slice(0, 19).replace('T', ' ')) + cell(r.kind.replace(/_/g, ' ')) + cell(r.description) + cell(r.counterpartyName || '') + cell(r.category) + (inn ? cell(money(r.amountCents), true) : cell('')) + (!inn ? cell(money(r.amountCents), true) : cell('')) + cell(money(r.balanceAfterCents), true) + cell(n?.note || '') + cell((n?.tags || []).join(', ')) + '</Row>'; }).join('');
  const out = '<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Transactions"><Table><Row>' + head.map(h => cell(h)).join('') + '</Row>' + body + '</Table></Worksheet></Workbook>';
  res.set({ 'Content-Type': 'application/vnd.ms-excel; charset=utf-8', 'Content-Disposition': 'attachment; filename="harborline-transactions.xls"' }).send(out);
}
async function leaderboard(req, res) {
  const me = String(req.session.user.id);
  const top = await User.aggregate([{ $match: { referredBy: { $ne: null }, referralRewardedAt: { $ne: null } } }, { $group: { _id: '$referredBy', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]);
  const names = new Map((await User.find({ _id: { $in: top.map(t => t._id) } }).select('name').lean()).map(u => [String(u._id), u.name]));
  const short = n => { const p = String(n || 'Customer').trim().split(/\s+/); return p[0] + (p[1] ? ' ' + p[1][0] + '.' : ''); };
  const mine = await User.countDocuments({ referredBy: me, referralRewardedAt: { $ne: null } });
  res.json({ top: top.map((t, i) => ({ rank: i + 1, name: short(names.get(String(t._id))), count: t.n, you: String(t._id) === me })), mine });
}
module.exports = { listNotes, saveNote, exportExcel, leaderboard, cleanTags };
