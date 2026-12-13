const mongoose = require('mongoose');
const crypto = require('crypto');
const VirtualCard = require('../models/VirtualCard');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const { cents, money, fmtMoney } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { queueEntryAlert } = require('../services/fundingReceiptService');
const { cardDetails } = require('./cardController');

const MAX_ACTIVE = 5;
const MAX_LIMIT = 500000; // $5,000 per virtual card
const CATS = ['Food & drink', 'Home & bills', 'Shopping', 'Transport', 'Health', 'Other'];

const shape = c => ({
  id: String(c._id), label: c.label, last4: c.last4, status: c.status, oneTime: c.oneTime, used: c.used,
  limit: money(c.limitCents), spent: money(c.spentCents), remaining: money(Math.max(0, c.limitCents - c.spentCents)),
  createdAt: c.createdAt
});

async function list(req, res) {
  const cards = await VirtualCard.find({ userId: req.session.user.id, status: { $ne: 'closed' } }).sort({ createdAt: -1 }).lean();
  res.json({ cards: cards.map(shape), max: MAX_ACTIVE, maxLimit: money(MAX_LIMIT) });
}

async function create(req, res) {
  const label = String(req.body.label || '').trim().slice(0, 40);
  const limit = cents(req.body.limit);
  if (label.length < 2) return res.status(400).json({ error: 'Give the card a name, for example "Netflix".' });
  if (!limit || limit < 100 || limit > MAX_LIMIT) return res.status(400).json({ error: 'Spending limit must be between $1.00 and $5,000.00.' });
  const active = await VirtualCard.countDocuments({ userId: req.session.user.id, status: { $ne: 'closed' } });
  if (active >= MAX_ACTIVE) return res.status(400).json({ error: `You can have up to ${MAX_ACTIVE} virtual cards. Close one first.` });
  const card = await VirtualCard.create({ userId: req.session.user.id, label, limitCents: limit, oneTime: !!req.body.oneTime, last4: String(crypto.randomInt(0, 10000)).padStart(4, '0') });
  res.json({ message: 'Virtual card created.', card: shape(card) });
}

async function setStatus(req, res) {
  const status = req.body.status;
  if (!['active', 'frozen', 'closed'].includes(status)) return res.status(400).json({ error: 'Choose active, frozen or closed.' });
  const card = await VirtualCard.findOne({ _id: req.params.id, userId: req.session.user.id, status: { $ne: 'closed' } });
  if (!card) return res.status(404).json({ error: 'Card not found.' });
  card.status = status; await card.save();
  res.json({ message: status === 'closed' ? 'Card closed for good.' : status === 'frozen' ? 'Card frozen.' : 'Card unfrozen.', card: shape(card) });
}

async function reveal(req, res) {
  const card = await VirtualCard.findOne({ _id: req.params.id, userId: req.session.user.id });
  if (!card || card.status === 'closed') return res.status(404).json({ error: 'Card not found.' });
  if (card.status !== 'active') return res.status(400).json({ error: 'Unfreeze this card to view its details.' });
  res.set('Cache-Control', 'no-store');
  res.json({ card: { label: card.label, ...cardDetails({ _id: 'v' + card._id, cardType: 'debit', last4: card.last4, createdAt: card.createdAt }) } });
}

// Simulated merchant purchase: charged to checking, but only within this card's own limit.
async function purchase(req, res) {
  const amount = cents(req.body.amount);
  const description = String(req.body.description || 'Online purchase').trim().slice(0, 100) || 'Online purchase';
  const category = CATS.includes(req.body.category) ? req.body.category : 'Other';
  if (!amount) return res.status(400).json({ error: 'Enter a valid purchase amount.' });
  const dbSession = await mongoose.startSession();
  let entryId, label;
  try {
    await dbSession.withTransaction(async () => {
      const card = await VirtualCard.findOne({ _id: req.params.id, userId: req.session.user.id }).session(dbSession);
      if (!card || card.status === 'closed') throw Object.assign(new Error('Card not found.'), { status: 404 });
      if (card.status !== 'active') throw Object.assign(new Error('This card is frozen.'), { status: 400 });
      if (card.oneTime && card.used) throw Object.assign(new Error('This one-time card has already been used.'), { status: 400 });
      if (card.spentCents + amount > card.limitCents) throw Object.assign(new Error('This is over the card limit. $' + fmtMoney(Math.max(0, card.limitCents - card.spentCents)) + ' left on it.'), { status: 400 });
      const account = await Account.findOne({ userId: req.session.user.id, accountType: 'checking' }).session(dbSession);
      if (!account) throw Object.assign(new Error('Checking account unavailable.'), { status: 404 });
      if (account.status !== 'active') throw Object.assign(new Error('This account is frozen.'), { status: 400 });
      if (account.balanceCents < amount) throw Object.assign(new Error('Insufficient checking balance.'), { status: 400 });
      account.balanceCents -= amount; await account.save({ session: dbSession });
      const [entry] = await LedgerEntry.create([{ transferGroup: 'vcard-' + crypto.randomUUID(), accountId: account._id, kind: 'card_purchase', amountCents: amount, balanceAfterCents: account.balanceCents, description: description + ' (virtual card ' + card.label + ')', category }], { session: dbSession });
      entryId = entry._id; label = card.label;
      card.spentCents += amount; if (card.oneTime) { card.used = true; card.status = 'closed'; }
      await card.save({ session: dbSession });
      await notify(req.session.user.id, 'Virtual card purchase', `$${fmtMoney(amount)} at ${description} on "${card.label}".`, dbSession);
    });
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); throw err; }
  finally { await dbSession.endSession(); }
  queueEntryAlert(entryId);
  res.json({ message: `Paid $${fmtMoney(amount)} with "${label}".` });
}

module.exports = { list, create, setStatus, reveal, purchase, CATS };
