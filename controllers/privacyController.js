const bcrypt = require('bcryptjs');
const User = require('../models/User');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const Beneficiary = require('../models/Beneficiary');
const SavingsGoal = require('../models/SavingsGoal');
const SupportTicket = require('../models/SupportTicket');
const { notify } = require('../services/notificationService');
const { money } = require('../utils/finance');

async function exportData(req, res) {
  const id = req.session.user.id;
  const user = await User.findById(id).select('name email onboarding createdAt settings emailOptIn transactionAlerts kycStatus').lean();
  const accounts = await Account.find({ userId: id }).lean();
  const ledger = await LedgerEntry.find({ accountId: { $in: accounts.map(a => a._id) } }).sort({ createdAt: -1 }).limit(5000).lean();
  const [beneficiaries, goals, tickets] = await Promise.all([Beneficiary.find({ userId: id }).lean(), SavingsGoal.find({ userId: id }).lean(), SupportTicket.find({ userId: id }).select('subject category message status createdAt replies').lean()]);
  const out = { exportedAt: new Date().toISOString(), profile: user, accounts: accounts.map(a => ({ accountNumber: a.accountNumber, type: a.accountType, nickname: a.nickname, status: a.status, balance: money(a.balanceCents) })), transactions: ledger.map(l => ({ date: l.createdAt, type: l.kind, amount: money(l.amountCents), balanceAfter: money(l.balanceAfterCents), description: l.description, counterparty: l.counterpartyName })), beneficiaries: beneficiaries.map(b => ({ name: b.name, accountNumber: b.accountNumber })), savingsGoals: goals.map(g => ({ name: g.name, target: money(g.targetCents), saved: money(g.savedCents) })), supportMessages: tickets };
  res.set('Content-Type', 'application/json');
  res.set('Content-Disposition', 'attachment; filename="my-harborline-data.json"');
  res.set('Cache-Control', 'no-store');
  res.send(JSON.stringify(out, null, 2));
}
async function requestDeletion(req, res) {
  const user = await User.findById(req.session.user.id).select('+passwordHash email name deletionRequestedAt isDemo');
  if (user.isDemo) return res.status(400).json({ error: 'Demo accounts are deleted automatically after 24 hours.' });
  if (!(await bcrypt.compare(String(req.body?.password || ''), user.passwordHash))) return res.status(403).json({ error: 'Your password is not correct.' });
  if (user.deletionRequestedAt) return res.status(400).json({ error: 'You already asked us to close your account.' });
  user.deletionRequestedAt = new Date(); await user.save();
  await SupportTicket.create({ userId: user._id, email: user.email, name: user.name, subject: 'Account closure and data deletion request', category: 'Other', priority: 'high', message: 'The customer asked to close their account and delete their data. Check the balance is cleared, then close the account.' });
  await notify(user._id, 'Closure requested', 'We received your request to close your account. Our team will contact you.');
  res.json({ message: 'Request sent. Our team will contact you to confirm and clear any remaining balance.' });
}
async function cancelDeletion(req, res) {
  await User.updateOne({ _id: req.session.user.id }, { $set: { deletionRequestedAt: null } });
  await SupportTicket.updateMany({ userId: req.session.user.id, subject: 'Account closure and data deletion request', status: { $ne: 'resolved' } }, { $set: { status: 'resolved' }, $push: { replies: { author: 'customer', message: 'The customer canceled this request.' } } });
  res.json({ message: 'Request canceled.' });
}
module.exports = { exportData, requestDeletion, cancelDeletion };
