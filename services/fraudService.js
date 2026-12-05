const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const TransferHold = require('../models/TransferHold');
const User = require('../models/User');
const { money, fmtMoney } = require('../utils/finance');
const { notify } = require('./notificationService');
const { sendMail } = require('./emailService');
const { renderEmail } = require('./emailTemplates');

const on = () => String(process.env.FRAUD_RULES || 'on').toLowerCase() !== 'off';
const NEW_PAYEE = () => Math.round((Number(process.env.FRAUD_NEW_PAYEE_AMOUNT) || 1000) * 100);

// Returns a plain-language reason when a transfer looks unusual, otherwise null.
async function check(userId, recipientNumber, amountCents) {
  if (!on()) return null;
  const recipient = await Account.findOne({ accountNumber: recipientNumber }).select('_id').lean();
  if (!recipient) return null;
  const mine = await Account.find({ userId }).distinct('_id');
  const prior = await LedgerEntry.countDocuments({ accountId: { $in: mine }, kind: 'transfer_out', counterpartyAccountId: recipient._id });
  if (prior === 0 && amountCents >= NEW_PAYEE()) return 'a large first payment to a new recipient';
  const tenMin = new Date(Date.now() - 10 * 60 * 1000);
  const recent = await LedgerEntry.countDocuments({ accountId: { $in: mine }, kind: 'transfer_out', createdAt: { $gte: tenMin } });
  if (recent >= 5) return 'several payments in a few minutes';
  const since = new Date(Date.now() - 90 * 86400000);
  const hist = await LedgerEntry.aggregate([{ $match: { accountId: { $in: mine }, kind: 'transfer_out', createdAt: { $gte: since } } }, { $group: { _id: null, n: { $sum: 1 }, avg: { $avg: '$amountCents' } } }]);
  if (hist[0] && hist[0].n >= 5 && amountCents >= 50000 && amountCents >= hist[0].avg * 5) return 'an amount much larger than your usual payments';
  return null;
}

async function createHold(userId, data, reason) {
  const hold = await TransferHold.create({ userId, fromAccountId: data.fromAccountId ? String(data.fromAccountId) : undefined, recipientNumber: data.recipientNumber, amountCents: data.amountCents, memo: data.memo, category: data.category, reason, expiresAt: new Date(Date.now() + 2 * 3600 * 1000) });
  const text = 'We paused a $' + fmtMoney(data.amountCents) + ' payment because it looked unusual (' + reason + '). Open Harborline and confirm it was you, or cancel it. Nothing has been sent.';
  await notify(userId, 'Payment on hold', text);
  try {
    const user = await User.findById(userId).select('email').lean();
    if (user) await sendMail({ to: user.email, subject: '[Harborline] Please confirm your payment', text: text + '\n\nIf this was not you, cancel it and contact support.', html: renderEmail({ title: 'Please confirm your payment', intro: text, note: 'If this was not you, cancel the payment in the app and contact support right away.' }) });
  } catch (e) { console.error('hold email', e.message); }
  return hold;
}
module.exports = { check, createHold };
