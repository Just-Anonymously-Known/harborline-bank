const crypto = require('crypto');
const mongoose = require('mongoose');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const { cents, money, fmtMoney } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { queueEntryAlert } = require('../services/fundingReceiptService');

// Billers customers can pay. Reference rules keep input sensible.
const PROVIDERS = [
  { id: 'electricity', group: 'Utilities', name: 'Electricity', refLabel: 'Meter number', refPattern: '^[0-9]{6,13}$' },
  { id: 'water', group: 'Utilities', name: 'Water', refLabel: 'Account number', refPattern: '^[0-9A-Za-z-]{5,20}$' },
  { id: 'internet', group: 'Utilities', name: 'Internet', refLabel: 'Account ID', refPattern: '^[0-9A-Za-z-]{5,20}$' },
  { id: 'tv', group: 'Utilities', name: 'TV subscription', refLabel: 'Smartcard number', refPattern: '^[0-9]{8,12}$' },
  { id: 'airtime-a', group: 'Airtime & data', name: 'Airtime · Network A', refLabel: 'Phone number', refPattern: '^\\+?[0-9]{8,15}$' },
  { id: 'airtime-b', group: 'Airtime & data', name: 'Airtime · Network B', refLabel: 'Phone number', refPattern: '^\\+?[0-9]{8,15}$' },
  { id: 'data-a', group: 'Airtime & data', name: 'Data bundle · Network A', refLabel: 'Phone number', refPattern: '^\\+?[0-9]{8,15}$' },
  { id: 'data-b', group: 'Airtime & data', name: 'Data bundle · Network B', refLabel: 'Phone number', refPattern: '^\\+?[0-9]{8,15}$' }
];
const MAX_BILL_CENTS = 500000; // $5,000 per payment

function providers(req, res) { res.json({ providers: PROVIDERS, max: money(MAX_BILL_CENTS) }); }

async function pay(req, res) {
  const provider = PROVIDERS.find(item => item.id === req.body.providerId);
  const reference = String(req.body.reference || '').trim();
  const amount = cents(req.body.amount);
  if (!provider) return res.status(400).json({ error: 'Choose a biller.' });
  if (!new RegExp(provider.refPattern).test(reference)) return res.status(400).json({ error: `Enter a valid ${provider.refLabel.toLowerCase()}.` });
  if (!amount || amount < 100 || amount > MAX_BILL_CENTS) return res.status(400).json({ error: 'Enter an amount between $1.00 and $5,000.00.' });
  const dbSession = await mongoose.startSession();
  let entryId, balance, createdAt, ref;
  try {
    await dbSession.withTransaction(async () => {
      const account = await Account.findOne(req.body.fromAccountId ? { _id: req.body.fromAccountId, userId: req.session.user.id } : { userId: req.session.user.id, accountType: 'checking' }).session(dbSession);
      if (!account) throw Object.assign(new Error('Account not found.'), { status: 404 });
      if (account.status !== 'active') throw Object.assign(new Error('This account is frozen.'), { status: 400 });
      if (account.balanceCents < amount) throw Object.assign(new Error('Insufficient funds for this payment.'), { status: 400 });
      account.balanceCents -= amount; balance = account.balanceCents;
      await account.save({ session: dbSession });
      const shown = reference.length > 4 ? '•••• ' + reference.slice(-4) : reference;
      const [entry] = await LedgerEntry.create([{ transferGroup: crypto.randomUUID(), accountId: account._id, counterpartyName: provider.name, kind: 'bill_payment', amountCents: amount, balanceAfterCents: account.balanceCents, description: `${provider.name} · ${shown}`.slice(0, 100), category: 'Home & bills' }], { session: dbSession, ordered: true });
      entryId = entry._id; createdAt = entry.createdAt; ref = String(entry._id).slice(-8).toUpperCase();
      await notify(req.session.user.id, 'Bill paid', `$${fmtMoney(amount)} paid to ${provider.name}.`, dbSession);
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  } finally { await dbSession.endSession(); }
  queueEntryAlert(entryId);
  res.json({ message: 'Payment successful.', balance: money(balance), payment: { reference: ref, provider: provider.name, amount: money(amount), createdAt, entryId: String(entryId) } });
}

module.exports = { providers, pay, PROVIDERS };
