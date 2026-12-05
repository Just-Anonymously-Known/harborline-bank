const Wallet = require('../models/Wallet');
const Account = require('../models/Account');
const fx = require('../services/fxService');
const { cents, money, fmtMoney } = require('../utils/finance');
const ledger = require('../services/ledgerService');
const { notify } = require('../services/notificationService');

const SPREAD = () => { const n = Number(process.env.WALLET_SPREAD); return Number.isFinite(n) && n >= 0 && n < 5 ? n / 100 : 0.005; };

async function list(req, res) {
  const [wallets, { rates, source }, currencies] = await Promise.all([Wallet.find({ userId: req.session.user.id }).lean(), fx.getRates(), fx.currencyList()]);
  const names = new Map(currencies.map(c => [c.code, c.name]));
  res.json({ source, spread: SPREAD() * 100, currencies: currencies.filter(c => c.code !== 'USD'), wallets: wallets.filter(w => w.balanceCents > 0 || true).map(w => { const r = Number(rates[w.currency] || 0); return { currency: w.currency, name: names.get(w.currency) || w.currency, balance: money(w.balanceCents), rate: r, valueUsd: r ? money(Math.floor(w.balanceCents / r)) : '0.00' }; }) });
}
async function rate(req, res) {
  const code = String(req.query.currency || '').toUpperCase();
  const { rates, source } = await fx.getRates();
  const r = Number(rates[code]);
  if (!r || code === 'USD') return res.status(400).json({ error: 'Choose a currency.' });
  res.json({ currency: code, rate: r, source, spread: SPREAD() * 100 });
}
async function convert(req, res) {
  const uid = req.session.user.id;
  const code = String(req.body.currency || '').toUpperCase();
  const dir = req.body.direction === 'to_usd' ? 'to_usd' : 'to_wallet';
  const amount = cents(req.body.amount);
  if (!amount) return res.status(400).json({ error: 'Enter an amount.' });
  if (!fx.CURRENCIES.some(([c]) => c === code) || code === 'USD') return res.status(400).json({ error: 'Choose a currency.' });
  const { rates } = await fx.getRates();
  const r = Number(rates[code]); if (!r) return res.status(400).json({ error: 'That currency is unavailable right now.' });
  const checking = await Account.findOne({ userId: uid, accountType: 'checking' }).select('_id').lean();
  const keep = 1 - SPREAD();
  const out = await ledger.tx(async s => {
    if (dir === 'to_wallet') {
      const got = Math.floor(amount * r * keep);
      if (got < 1) throw ledger.fail(400, 'That amount is too small.');
      await ledger.debit(s, checking._id, amount, { kind: 'fx_convert_out', description: 'Converted to ' + code, counterpartyName: code + ' wallet', insufficient: 'Insufficient funds in your checking account.' });
      await Wallet.updateOne({ userId: uid, currency: code }, { $inc: { balanceCents: got } }, { upsert: true, session: s });
      return { spent: amount, got };
    }
    const w = await Wallet.findOneAndUpdate({ userId: uid, currency: code, balanceCents: { $gte: amount } }, { $inc: { balanceCents: -amount } }, { new: true, session: s });
    if (!w) throw ledger.fail(400, 'Insufficient ' + code + ' balance.');
    const usd = Math.floor(amount / r * keep);
    if (usd < 1) throw ledger.fail(400, 'That amount is too small.');
    await ledger.credit(s, checking._id, usd, { kind: 'fx_convert_in', description: 'Converted from ' + code, counterpartyName: code + ' wallet' });
    return { spent: amount, got: usd };
  });
  const msg = dir === 'to_wallet' ? 'Converted $' + fmtMoney(out.spent) + ' to ' + fmtMoney(out.got) + ' ' + code + '.' : 'Converted ' + fmtMoney(out.spent) + ' ' + code + ' to $' + fmtMoney(out.got) + '.';
  await notify(uid, 'Currency converted', msg);
  res.json({ message: msg });
}
module.exports = { list, rate, convert };
