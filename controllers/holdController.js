const TransferHold = require('../models/TransferHold');
const { money } = require('../utils/finance');

async function list(req, res) {
  const holds = await TransferHold.find({ userId: req.session.user.id, status: 'pending', expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 }).lean();
  res.json({ holds: holds.map(h => ({ id: String(h._id), amount: money(h.amountCents), recipientAccount: '•••• ' + h.recipientNumber.slice(-4), memo: h.memo, reason: h.reason, expiresAt: h.expiresAt, createdAt: h.createdAt })) });
}
async function confirm(req, res) {
  const hold = await TransferHold.findOneAndUpdate({ _id: String(req.params.id), userId: req.session.user.id, status: 'pending', expiresAt: { $gt: new Date() } }, { status: 'confirmed', confirmedAt: new Date() }, { new: true });
  if (!hold) return res.status(404).json({ error: 'This payment is no longer waiting. It may have expired or been canceled.' });
  req.body = { accountNumber: hold.recipientNumber, amount: money(hold.amountCents), memo: hold.memo, category: hold.category };
  if (hold.fromAccountId) req.body.fromAccountId = hold.fromAccountId;
  req._holdConfirmed = true;
  res.on('finish', () => { if (res.statusCode >= 400) TransferHold.updateOne({ _id: hold._id }, { status: 'pending' }).catch(() => {}); });
  return require('./customerController').transfer(req, res);
}
async function cancel(req, res) {
  const hold = await TransferHold.findOneAndUpdate({ _id: String(req.params.id), userId: req.session.user.id, status: 'pending' }, { status: 'canceled' }, { new: true });
  if (!hold) return res.status(404).json({ error: 'Payment not found.' });
  res.json({ message: 'Payment canceled. Nothing was sent.' });
}
module.exports = { list, confirm, cancel };
