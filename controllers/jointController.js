const Account = require('../models/Account');
const User = require('../models/User');
const { notify } = require('../services/notificationService');
const { money } = require('../utils/finance');
const { createAccountNumber } = require('../config/database');

const view = (a, me, names) => ({ id: String(a._id), accountNumber: a.accountNumber, nickname: a.nickname, balance: money(a.balanceCents), status: a.status, owner: String(a.userId) === String(me), ownerName: names.get(String(a.userId)) || '', holders: (a.jointUserIds || []).map(id => names.get(String(id)) || 'Partner') });
async function state(req, res) {
  const me = req.session.user.id;
  const mine = await Account.find({ accountType: 'joint', $or: [{ userId: me }, { jointUserIds: me }] }).lean();
  const invites = await Account.find({ accountType: 'joint', jointPending: me }).lean();
  const ids = [...new Set([...mine, ...invites].flatMap(a => [String(a.userId), ...(a.jointUserIds || []).map(String), ...(a.jointPending || []).map(String)]))];
  const users = await User.find({ _id: { $in: ids } }).select('name').lean();
  const names = new Map(users.map(u => [String(u._id), u.name]));
  res.json({ accounts: mine.map(a => ({ ...view(a, me, names), pending: (a.jointPending || []).map(id => names.get(String(id)) || 'Invited') })), invites: invites.map(a => ({ id: String(a._id), from: names.get(String(a.userId)) || 'A customer', nickname: a.nickname })) });
}
async function create(req, res) {
  const me = req.session.user.id;
  const email = String(req.body.partnerEmail || '').trim().toLowerCase();
  const nickname = String(req.body.nickname || 'Joint account').trim().slice(0, 40) || 'Joint account';
  const partner = await User.findOne({ email, role: 'customer', verified: true }).select('name').lean();
  if (!partner) return res.status(404).json({ error: 'No Harborline customer uses that email.' });
  if (String(partner._id) === String(me)) return res.status(400).json({ error: 'Invite someone else to share the account.' });
  if (await Account.exists({ userId: me, accountType: 'joint' })) return res.status(400).json({ error: 'You already have a joint account.' });
  const a = await Account.create({ userId: me, accountNumber: await createAccountNumber(), accountType: 'joint', nickname, jointPending: [partner._id] });
  const owner = await User.findById(me).select('name').lean();
  await notify(partner._id, 'Joint account invitation', (owner?.name || 'A customer') + ' invited you to share a joint account. Open Accounts to accept.');
  res.status(201).json({ message: 'Invitation sent to ' + partner.name + '. The account opens for both of you once they accept.' });
}
async function accept(req, res) {
  const me = req.session.user.id;
  const a = await Account.findOneAndUpdate({ _id: String(req.params.id), accountType: 'joint', jointPending: me }, { $pull: { jointPending: me }, $addToSet: { jointUserIds: me } }, { new: true });
  if (!a) return res.status(404).json({ error: 'Invitation not found.' });
  await notify(a.userId, 'Joint account accepted', 'Your joint account is now shared.');
  res.json({ message: 'You now share this account.' });
}
async function decline(req, res) {
  const me = req.session.user.id;
  const a = await Account.findOneAndUpdate({ _id: String(req.params.id), accountType: 'joint', jointPending: me }, { $pull: { jointPending: me } }, { new: true });
  if (!a) return res.status(404).json({ error: 'Invitation not found.' });
  res.json({ message: 'Invitation declined.' });
}
async function leave(req, res) {
  const me = req.session.user.id;
  const a = await Account.findOne({ _id: String(req.params.id), accountType: 'joint', $or: [{ userId: me }, { jointUserIds: me }] });
  if (!a) return res.status(404).json({ error: 'Account not found.' });
  if (String(a.userId) === String(me)) {
    if (a.balanceCents > 0) return res.status(400).json({ error: 'Move the balance out before closing the joint account.' });
    a.status = 'closed'; a.jointUserIds = []; a.jointPending = []; await a.save();
    return res.json({ message: 'Joint account closed.' });
  }
  if (a.balanceCents > 0) { /* partner leaves, owner keeps the money */ }
  a.jointUserIds = a.jointUserIds.filter(id => String(id) !== String(me)); await a.save();
  await notify(a.userId, 'Joint account partner left', 'Your partner left the joint account.');
  res.json({ message: 'You left the joint account.' });
}
module.exports = { state, create, accept, decline, leave };
