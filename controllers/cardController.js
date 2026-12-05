const mongoose = require('mongoose');
const crypto = require('crypto');
const Card = require('../models/Card');
const CardTransaction = require('../models/CardTransaction');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const { cents, money, fmtMoney } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { sendTransactionAlert } = require('../services/emailAlertService');
const { queueEntryAlert } = require('../services/fundingReceiptService');

async function listCards(req, res) {
  let cards = await Card.find({ userId: req.session.user.id }).sort({ cardType: 1 }).lean();
  if (!cards.length) {
    const generated = await Card.create([
      { userId: req.session.user.id, cardType: 'debit', last4: String(crypto.randomInt(0, 10000)).padStart(4, '0') },
      { userId: req.session.user.id, cardType: 'credit', last4: String(crypto.randomInt(0, 10000)).padStart(4, '0'), creditLimitCents: 500000 }
    ]);
    cards = generated.map(card => card.toObject());
  }
  res.json({ cards: cards.map(card => ({
    id: String(card._id), cardType: card.cardType, last4: card.last4, status: card.status,
    creditLimit: money(card.creditLimitCents), monthlyLimit: card.monthlyLimitCents ? money(card.monthlyLimitCents) : null, balance: money(card.balanceCents), rewardsPoints: card.rewardsPoints,
    ...(card.cardType === 'credit' ? (() => { const d = require('../services/automationService').cardDue(card.balanceCents); return { minimumPayment: money(d.minimumCents), dueDate: d.dueDate }; })() : {})
  })) });
}

function luhnValid(n) { let s = 0; for (let i = n.length - 1, dbl = false; i >= 0; i--, dbl = !dbl) { let d = Number(n[i]); if (dbl) { d *= 2; if (d > 9) d -= 9; } s += d; } return s % 10 === 0; }
function luhn(body) {
  let sum = 0;
  for (let i = body.length - 1, dbl = true; i >= 0; i--, dbl = !dbl) { let d = Number(body[i]); if (dbl) { d *= 2; if (d > 9) d -= 9; } sum += d; }
  return String((10 - (sum % 10)) % 10);
}
// Card number, expiry and CVV are derived (not stored) from a server secret, so they are stable but never in the database.
function cardDetails(card) {
  const secret = process.env.DATA_ENC_KEY || process.env.SESSION_SECRET || 'harborline-dev';
  const h = crypto.createHmac('sha256', secret).update('card:' + card._id).digest();
  let head = (card.cardType === 'debit' ? '4' : '5');
  for (let i = 0; head.length < 11; i++) head += String(h[i] % 10);
  const tail = String(card.last4).padStart(4, '0');
  let digits = '';
  for (let d = 0; d < 10; d++) { const c = head + d + tail; if (luhnValid(c)) { digits = c; break; } }
  const exp = new Date(card.createdAt || Date.now()); exp.setUTCFullYear(exp.getUTCFullYear() + 4);
  const cvv = String(((h[20] << 8) | h[21]) % 1000).padStart(3, '0');
  return { number: digits.replace(/(\d{4})(?=\d)/g, '$1 '), expiry: String(exp.getUTCMonth() + 1).padStart(2, '0') + '/' + String(exp.getUTCFullYear()).slice(-2), cvv };
}
async function revealCard(req, res) {
  const card = await Card.findOne({ userId: req.session.user.id, cardType: req.params.type });
  if (!card) return res.status(404).json({ error: 'Card not found.' });
  if (card.status !== 'active') return res.status(400).json({ error: 'Unlock this card to view its details.' });
  res.set('Cache-Control', 'no-store');
  res.json({ card: { type: card.cardType, ...cardDetails(card) } });
}
async function setCardLimit(req, res) {
  const raw = String(req.body.limit ?? '').trim();
  const limit = raw === '' || raw === '0' ? 0 : cents(raw);
  if (limit === null) return res.status(400).json({ error: 'Enter a valid amount, or leave it empty for no limit.' });
  const card = await Card.findOneAndUpdate({ userId: req.session.user.id, cardType: req.params.type }, { monthlyLimitCents: limit }, { new: true });
  if (!card) return res.status(404).json({ error: 'Card not found.' });
  res.json({ message: limit ? 'Monthly limit set to $' + fmtMoney(limit) + '.' : 'Monthly limit removed.', monthlyLimit: limit ? money(limit) : null });
}
async function overLimit(card, amount, session) {
  if (!card.monthlyLimitCents) return;
  const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
  const rows = await CardTransaction.aggregate([{ $match: { cardId: card._id, kind: 'purchase', createdAt: { $gte: start } } }, { $group: { _id: null, t: { $sum: '$amountCents' } } }]).session(session);
  if ((rows[0]?.t || 0) + amount > card.monthlyLimitCents) throw Object.assign(new Error('This purchase is over your monthly card limit of $' + fmtMoney(card.monthlyLimitCents) + '.'), { status: 400 });
}

async function setCardStatus(req, res) {
  const status = req.body.status;
  if (!['active', 'locked'].includes(status)) return res.status(400).json({ error: 'Choose active or locked.' });
  const card = await Card.findOneAndUpdate({ userId: req.session.user.id, cardType: req.params.type }, { status }, { new: true });
  if (!card) return res.status(404).json({ error: 'Card not found.' });
  res.json({ message: `${card.cardType === 'debit' ? 'Debit' : 'Credit'} card ${status}.`, status: card.status });
}

async function debitPurchase(req, res) {
  const amount = cents(req.body.amount);
  const description = String(req.body.description || 'Card purchase').trim().slice(0, 100) || 'Card purchase';
  const categories = ['Food & drink', 'Home & bills', 'Shopping', 'Transport', 'Health', 'Other'];
  const category = categories.includes(req.body.category) ? req.body.category : 'Other';
  if (!amount) return res.status(400).json({ error: 'Enter a valid purchase amount.' });
  const dbSession = await mongoose.startSession();
  let remaining, entryId, roundedUp = 0;
  try {
    await dbSession.withTransaction(async () => {
      const card = await Card.findOne({ userId: req.session.user.id, cardType: 'debit' }).session(dbSession);
      const account = await Account.findOne({ userId: req.session.user.id, accountType: 'checking' }).session(dbSession);
      if (!card || !account) throw Object.assign(new Error('Debit card or checking account unavailable.'), { status: 404 });
      if (card.status !== 'active') throw Object.assign(new Error('Unlock your debit card before using it.'), { status: 400 });
      if (account.status !== 'active') throw Object.assign(new Error('This account is frozen.'), { status: 400 });
      if (account.balanceCents < amount) throw Object.assign(new Error('Insufficient checking balance.'), { status: 400 });
      await overLimit(card, amount, dbSession);
      account.balanceCents -= amount;
      remaining = account.balanceCents;
      await account.save({ session: dbSession });
      const [ledger] = await LedgerEntry.create([{
        transferGroup: `purchase-${Date.now()}`, accountId: account._id, kind: 'card_purchase',
        amountCents: amount, balanceAfterCents: remaining, description, category
      }], { session: dbSession });
      entryId = ledger._id;
      roundedUp = await require('../services/automationService').roundUp(dbSession, req.session.user.id, account, amount);
      remaining = account.balanceCents;
      await CardTransaction.create([{ userId: req.session.user.id, cardId: card._id, kind: 'purchase', amountCents: amount, description, category }], { session: dbSession });
      await notify(req.session.user.id, 'Debit card purchase', `$${fmtMoney(amount)} at ${description}.`, dbSession);
    });
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); throw err; }
  finally { await dbSession.endSession(); }
  queueEntryAlert(entryId);
  require('../services/notificationService').spendingAlert(req.session.user.id, amount, description);
  res.json({ message: roundedUp ? 'Card purchase recorded. $' + money(roundedUp) + ' rounded up to savings.' : 'Card purchase recorded.', balance: money(remaining), roundUp: money(roundedUp) });
}

async function creditPurchase(req, res) {
  const amount = cents(req.body.amount);
  const description = String(req.body.description || 'Card purchase').trim().slice(0, 100) || 'Card purchase';
  const categories = ['Food & drink', 'Home & bills', 'Shopping', 'Transport', 'Health', 'Other'];
  const category = categories.includes(req.body.category) ? req.body.category : 'Other';
  if (!amount) return res.status(400).json({ error: 'Enter a valid purchase amount.' });
  const dbSession = await mongoose.startSession();
  let balance;
  try {
    await dbSession.withTransaction(async () => {
      const card = await Card.findOne({ userId: req.session.user.id, cardType: 'credit' }).session(dbSession);
      if (!card) throw Object.assign(new Error('Credit card unavailable.'), { status: 404 });
      if (card.status !== 'active') throw Object.assign(new Error('Unlock your credit card before using it.'), { status: 400 });
      if (card.balanceCents + amount > card.creditLimitCents) throw Object.assign(new Error('Purchase exceeds the available credit.'), { status: 400 });
      await overLimit(card, amount, dbSession);
      card.balanceCents += amount;
      card.rewardsPoints += Math.floor(amount / 100);
      balance = card.balanceCents;
      await card.save({ session: dbSession });
      await CardTransaction.create([{ userId: req.session.user.id, cardId: card._id, kind: 'purchase', amountCents: amount, description, category }], { session: dbSession });
      await notify(req.session.user.id, 'Credit card purchase', `$${fmtMoney(amount)} at ${description}.`, dbSession);
    });
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); throw err; }
  finally { await dbSession.endSession(); }
  await sendTransactionAlert(req.session.user.id, 'Credit card purchase', `$${fmtMoney(amount)} at ${description}.`);
  res.json({ message: 'Card purchase recorded.', balance: money(balance) });
}

async function payCreditCard(req, res) {
  const amount = cents(req.body.amount);
  if (!amount) return res.status(400).json({ error: 'Enter a valid payment amount.' });
  const dbSession = await mongoose.startSession();
  let cardBalance, paymentEntryId;
  try {
    await dbSession.withTransaction(async () => {
      const card = await Card.findOne({ userId: req.session.user.id, cardType: 'credit' }).session(dbSession);
      const account = await Account.findOne({ userId: req.session.user.id, accountType: 'checking' }).session(dbSession);
      if (!card || !account) throw Object.assign(new Error('Credit card or checking account unavailable.'), { status: 404 });
      if (account.status !== 'active') throw Object.assign(new Error('This account is frozen.'), { status: 400 });
      if (card.balanceCents < amount) throw Object.assign(new Error('Payment exceeds the credit card balance.'), { status: 400 });
      if (account.balanceCents < amount) throw Object.assign(new Error('Insufficient checking balance.'), { status: 400 });
      card.balanceCents -= amount;
      account.balanceCents -= amount;
      cardBalance = card.balanceCents;
      await card.save({ session: dbSession });
      await account.save({ session: dbSession });
      await CardTransaction.create([{ userId: req.session.user.id, cardId: card._id, kind: 'payment', amountCents: amount, description: 'Credit card payment', category: 'Payment' }], { session: dbSession });
      const [paymentLedger] = await LedgerEntry.create([{ transferGroup: `card-payment-${Date.now()}`, accountId: account._id, kind: 'card_payment', amountCents: amount, balanceAfterCents: account.balanceCents, description: 'Credit card payment', category: 'Other' }], { session: dbSession });
      paymentEntryId = paymentLedger._id;
      await notify(req.session.user.id, 'Credit card payment', `A $${fmtMoney(amount)} payment was made.`, dbSession);
    });
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); throw err; }
  finally { await dbSession.endSession(); }
  queueEntryAlert(paymentEntryId);
  res.json({ message: 'Credit card payment recorded.', cardBalance: money(cardBalance) });
}

async function creditStatement(req, res) {
  const month = String(req.query.month || new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'Choose a valid month.' });
  const [year, monthNumber] = month.split('-').map(Number);
  const start = new Date(Date.UTC(year, monthNumber - 1, 1));
  const end = new Date(Date.UTC(year, monthNumber, 1));
  const card = await Card.findOne({ userId: req.session.user.id, cardType: 'credit' }).lean();
  if (!card) return res.status(404).json({ error: 'Credit card unavailable.' });
  const activity = await CardTransaction.find({ cardId: card._id, createdAt: { $gte: start, $lt: end } }).sort({ createdAt: -1 }).lean();
  const purchases = activity.filter(item => item.kind === 'purchase').reduce((sum, item) => sum + item.amountCents, 0);
  const payments = activity.filter(item => item.kind === 'payment').reduce((sum, item) => sum + item.amountCents, 0);
  const due = require('../services/automationService').cardDue(card.balanceCents);
  res.json({ month, minimumPayment: money(due.minimumCents), dueDate: due.dueDate, balance: money(card.balanceCents), creditLimit: money(card.creditLimitCents), purchases: money(purchases), payments: money(payments), rewardsPoints: card.rewardsPoints, activity: activity.map(item => ({ ...item, amount: money(item.amountCents) })) });
}

module.exports = { revealCard, setCardLimit, cardDetails, listCards, setCardStatus, debitPurchase, creditPurchase, payCreditCard, creditStatement };
