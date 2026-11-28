const crypto = require('crypto');
const mongoose = require('mongoose');
const Account = require('../models/Account');
const User = require('../models/User');
const LedgerEntry = require('../models/LedgerEntry');
const MoneyRequest = require('../models/MoneyRequest');
const { cents, money, fmtMoney, DEFAULT_DAILY_LIMIT_CENTS } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { queueEntryAlert } = require('../services/fundingReceiptService');

const view = (item, me, names) => ({
  id: String(item._id), amount: money(item.amountCents), reason: item.reason, status: item.status, createdAt: item.createdAt,
  direction: String(item.requesterId) === String(me) ? 'outgoing' : 'incoming',
  name: names.get(String(String(item.requesterId) === String(me) ? item.payerId : item.requesterId)) || 'Harborline customer'
});

async function list(req, res) {
  const me = req.session.user.id;
  const items = await MoneyRequest.find({ $or: [{ requesterId: me }, { payerId: me }] }).sort({ createdAt: -1 }).limit(60).lean();
  const ids = [...new Set(items.flatMap(item => [String(item.requesterId), String(item.payerId)]))];
  const users = await User.find({ _id: { $in: ids } }).select('name').lean();
  const names = new Map(users.map(user => [String(user._id), user.name]));
  res.json({ requests: items.map(item => view(item, me, names)) });
}

async function create(req, res) {
  const me = req.session.user.id;
  const number = String(req.body.accountNumber || '').replace(/\s/g, '');
  const amount = cents(req.body.amount);
  const reason = String(req.body.reason || '').trim().slice(0, 100);
  if (!/^\d{10}$/.test(number) || !amount || amount > 1000000000 || reason.length < 2) return res.status(400).json({ error: 'Enter the customer’s 10-digit account number, an amount and a reason.' });
  const account = await Account.findOne({ accountNumber: number, status: 'active' }).lean();
  const payer = account && await User.findOne({ _id: account.userId, role: 'customer', verified: true }).select('name').lean();
  if (!payer) return res.status(404).json({ error: 'No Harborline account matches this number.' });
  if (String(payer._id) === String(me)) return res.status(400).json({ error: 'You cannot request money from yourself.' });
  const pending = await MoneyRequest.countDocuments({ requesterId: me, status: 'pending' });
  if (pending >= 20) return res.status(429).json({ error: 'You have too many open requests. Wait for some to be answered.' });
  const requester = await User.findById(me).select('name').lean();
  const item = await MoneyRequest.create({ requesterId: me, payerId: payer._id, amountCents: amount, reason });
  await notify(payer._id, 'Money request', `${requester?.name || 'A customer'} requested $${fmtMoney(amount)}: ${reason}`);
  res.status(201).json({ message: `Request for $${fmtMoney(amount)} sent to ${payer.name}.`, id: String(item._id) });
}

async function respond(req, res, action) {
  const me = req.session.user.id;
  const item = await MoneyRequest.findById(req.params.id);
  if (!item || item.status !== 'pending') return res.status(404).json({ error: 'This request is no longer open.' });
  if (action === 'cancel') {
    if (String(item.requesterId) !== String(me)) return res.status(403).json({ error: 'Only the requester can cancel.' });
    item.status = 'canceled'; item.respondedAt = new Date(); await item.save();
    return res.json({ message: 'Request canceled.' });
  }
  if (String(item.payerId) !== String(me)) return res.status(403).json({ error: 'This request is not addressed to you.' });
  if (action === 'decline') {
    item.status = 'declined'; item.respondedAt = new Date(); await item.save();
    await notify(item.requesterId, 'Request declined', `Your $${fmtMoney(item.amountCents)} request was declined.`);
    return res.json({ message: 'Request declined.' });
  }
  // pay
  const dbSession = await mongoose.startSession();
  let outId, inId, balance, requesterName;
  try {
    await dbSession.withTransaction(async () => {
      const fresh = await MoneyRequest.findOne({ _id: item._id, status: 'pending', payerId: me }).session(dbSession);
      if (!fresh) throw Object.assign(new Error('This request is no longer open.'), { status: 409 });
      const [payerAccount, receiverAccount, payerUser, requesterUser] = await Promise.all([
        Account.findOne(req.body.fromAccountId ? { _id: req.body.fromAccountId, userId: me } : { userId: me, accountType: 'checking' }).session(dbSession),
        Account.findOne({ userId: fresh.requesterId, accountType: 'checking' }).session(dbSession),
        User.findById(me).session(dbSession),
        User.findById(fresh.requesterId).session(dbSession)
      ]);
      if (!payerAccount || !receiverAccount || !requesterUser || payerAccount.status !== 'active' || receiverAccount.status !== 'active') throw Object.assign(new Error('An account is unavailable or frozen.'), { status: 400 });
      if (payerUser.transferReviewThresholdCents > 0 && fresh.amountCents >= payerUser.transferReviewThresholdCents) throw Object.assign(new Error('Amounts this large need administrator review. Send a normal transfer instead.'), { status: 409 });
      if (payerAccount.balanceCents < fresh.amountCents) throw Object.assign(new Error('Insufficient funds to pay this request.'), { status: 400 });
      const accountIds = await Account.find({ userId: me }).distinct('_id').session(dbSession);
      const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
      const totals = await LedgerEntry.aggregate([{ $match: { accountId: { $in: accountIds }, kind: 'transfer_out', createdAt: { $gte: dayStart } } }, { $group: { _id: null, total: { $sum: '$amountCents' } } }]).session(dbSession);
      const limit = payerUser.dailyTransferLimitCents || DEFAULT_DAILY_LIMIT_CENTS;
      if (payerUser.perTransferLimitCents > 0 && fresh.amountCents > payerUser.perTransferLimitCents) throw Object.assign(new Error(`This payment exceeds your per-transaction limit of $${fmtMoney(payerUser.perTransferLimitCents)}.`), { status: 400 });
      if ((totals[0]?.total || 0) + fresh.amountCents > limit) throw Object.assign(new Error(`This payment exceeds your daily limit of $${fmtMoney(limit)}.`), { status: 400 });
      payerAccount.balanceCents -= fresh.amountCents; receiverAccount.balanceCents += fresh.amountCents; balance = payerAccount.balanceCents;
      await payerAccount.save({ session: dbSession }); await receiverAccount.save({ session: dbSession });
      requesterName = requesterUser.name;
      const transferGroup = crypto.randomUUID();
      const created = await LedgerEntry.create([
        { transferGroup, accountId: payerAccount._id, counterpartyAccountId: receiverAccount._id, counterpartyName: requesterUser.name, kind: 'transfer_out', amountCents: fresh.amountCents, balanceAfterCents: payerAccount.balanceCents, description: fresh.reason, category: 'Transfer' },
        { transferGroup, accountId: receiverAccount._id, counterpartyAccountId: payerAccount._id, counterpartyName: payerUser.name, kind: 'transfer_in', amountCents: fresh.amountCents, balanceAfterCents: receiverAccount.balanceCents, description: fresh.reason, category: 'Transfer' }
      ], { session: dbSession, ordered: true });
      outId = created[0]._id; inId = created[1]._id;
      fresh.status = 'paid'; fresh.respondedAt = new Date(); await fresh.save({ session: dbSession });
      await notify(requesterUser._id, 'Request paid', `${payerUser.name} paid your $${fmtMoney(fresh.amountCents)} request.`, dbSession);
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  } finally { await dbSession.endSession(); }
  queueEntryAlert(outId); queueEntryAlert(inId);
  res.json({ message: `Paid $${fmtMoney(item.amountCents)} to ${requesterName}.`, balance: money(balance) });
}

module.exports = { list, create, pay: (req, res) => respond(req, res, 'pay'), decline: (req, res) => respond(req, res, 'decline'), cancel: (req, res) => respond(req, res, 'cancel') };
