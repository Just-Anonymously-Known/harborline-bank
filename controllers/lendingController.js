const Loan = require('../models/Loan');
const FixedDeposit = require('../models/FixedDeposit');
const User = require('../models/User');
const Account = require('../models/Account');
const { cents, money, fmtMoney } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { recordAdminAction } = require('../services/auditService');
const ledger = require('../services/ledgerService');

const OVERDRAFT_FEE = 0.015;
const FD_RATES = { 3: 6, 6: 8, 12: 10 };
function loanView(l) { return { id: String(l._id), kind: l.kind, status: l.status, principal: money(l.principalCents), outstanding: money(l.outstandingCents), purpose: l.purpose, createdAt: l.createdAt }; }
async function draw(req, res) {
  const uid = req.session.user.id;
  const amount = cents(req.body.amount);
  if (!amount) return res.status(400).json({ error: 'Enter an amount.' });
  const user = await User.findById(uid).select('overdraftLimitCents').lean();
  const checking = await Account.findOne({ userId: uid, accountType: 'checking' }).select('_id').lean();
  const result = await ledger.tx(async s => {
    const active = await Loan.find({ userId: uid, kind: 'overdraft', status: 'active' }).session(s);
    const used = active.reduce((sum, l) => sum + l.outstandingCents, 0);
    const fee = Math.round(amount * OVERDRAFT_FEE);
    if (!user.overdraftLimitCents || used + amount + fee > user.overdraftLimitCents) throw ledger.fail(400, 'That is above your available overdraft. Available: $' + fmtMoney(Math.max(0, (user.overdraftLimitCents || 0) - used)) + '.');
    const [l] = await Loan.create([{ userId: uid, kind: 'overdraft', principalCents: amount, aprPercent: 0, termMonths: 0, monthlyCents: 0, totalCents: amount + fee, outstandingCents: amount + fee, purpose: 'Overdraft draw (fee $' + fmtMoney(fee) + ')', status: 'active', disbursedAt: new Date(), accountId: checking._id }], { session: s });
    await ledger.credit(s, checking._id, amount, { kind: 'loan_disbursement', description: 'Overdraft draw', counterpartyName: 'Harborline overdraft' });
    return { l, fee };
  });
  await notify(uid, 'Overdraft used', '$' + fmtMoney(amount) + ' was added to your checking account. Repay $' + fmtMoney(amount + result.fee) + ' when you can.');
  res.status(201).json({ message: '$' + fmtMoney(amount) + ' added to your checking account. A fee of $' + fmtMoney(result.fee) + ' applies.', loan: loanView(result.l) });
}

async function adminOverdraft(req, res) {
  const limit = req.body.limit === '' || Number(req.body.limit) === 0 ? 0 : cents(req.body.limit);
  if (limit === null || limit > 1000000000) return res.status(400).json({ error: 'Enter a valid limit.' });
  const key = String(req.params.id);
  const user = await User.findOneAndUpdate(key.includes('@') ? { email: key.toLowerCase(), role: 'customer' } : /^[a-f0-9]{24}$/.test(key) ? { _id: key, role: 'customer' } : { _id: null }, { overdraftLimitCents: limit }, { new: true });
  if (!user) return res.status(404).json({ error: 'Customer not found.' });
  await recordAdminAction(req, 'set_overdraft', String(user._id), { limit: money(limit) });
  await notify(user._id, 'Overdraft limit updated', limit ? 'Your overdraft limit is now $' + fmtMoney(limit) + '.' : 'Your overdraft facility was removed.');
  res.json({ message: 'Overdraft limit saved.' });
}

// --- fixed deposits ---
const fdView = d => ({ id: String(d._id), principal: money(d.principalCents), termMonths: d.termMonths, apr: d.aprPercent, interest: money(d.interestCents), maturesAt: d.maturesAt, status: d.status, createdAt: d.createdAt });
async function fdList(req, res) {
  const items = await FixedDeposit.find({ userId: req.session.user.id }).sort({ createdAt: -1 }).limit(30).lean();
  res.json({ deposits: items.map(fdView), rates: Object.entries(FD_RATES).map(([m, a]) => ({ months: Number(m), apr: a })), min: '100.00' });
}
async function fdOpen(req, res) {
  const uid = req.session.user.id, amount = cents(req.body.amount), months = Number(req.body.termMonths);
  if (!amount || amount < 10000) return res.status(400).json({ error: 'The minimum is $100.' });
  if (!FD_RATES[months]) return res.status(400).json({ error: 'Choose 3, 6 or 12 months.' });
  const wanted = /^[a-f0-9]{24}$/.test(String(req.body.accountId || '')) ? await Account.findOne({ _id: String(req.body.accountId), userId: uid }).select('_id accountType').lean() : null;
  const acct = wanted || await Account.findOne({ userId: uid, accountType: 'checking' }).select('_id accountType').lean();
  const apr = FD_RATES[months], interest = Math.floor(amount * apr / 100 * months / 12);
  const dep = await ledger.tx(async s => {
    await ledger.debit(s, acct._id, amount, { kind: 'deposit_lock', description: 'Fixed deposit (' + months + ' months)', insufficient: 'Insufficient funds for this deposit.' });
    const [d] = await FixedDeposit.create([{ userId: uid, accountId: acct._id, principalCents: amount, termMonths: months, aprPercent: apr, interestCents: interest, maturesAt: addMonths(new Date(), months) }], { session: s });
    return d;
  });
  await notify(uid, 'Fixed deposit opened', '$' + fmtMoney(amount) + ' locked for ' + months + ' months at ' + apr + '% a year.');
  res.status(201).json({ message: 'Fixed deposit opened. You will earn $' + fmtMoney(interest) + ' at maturity.', deposit: fdView(dep) });
}
async function fdBreak(req, res) {
  const uid = req.session.user.id;
  const dep = await FixedDeposit.findOne({ _id: String(req.params.id), userId: uid, status: 'active' });
  if (!dep) return res.status(404).json({ error: 'Deposit not found.' });
  const penalty = Math.round(dep.principalCents * 0.01), back = dep.principalCents - penalty;
  await ledger.tx(async s => {
    const d = await FixedDeposit.findOneAndUpdate({ _id: dep._id, status: 'active' }, { status: 'broken' }, { new: true, session: s });
    if (!d) throw ledger.fail(400, 'This deposit was already closed.');
    await ledger.credit(s, dep.accountId, back, { kind: 'deposit_return', description: 'Fixed deposit closed early', counterpartyName: 'Harborline deposits' });
  });
  res.json({ message: 'Deposit closed early. $' + fmtMoney(back) + ' returned (1% early-exit fee, no interest).' });
}
async function matureDeposits() {
  const due = await FixedDeposit.find({ status: 'active', maturesAt: { $lte: new Date() } }).limit(30);
  for (const dep of due) {
    try {
      await ledger.tx(async s => {
        const d = await FixedDeposit.findOneAndUpdate({ _id: dep._id, status: 'active' }, { status: 'matured' }, { new: true, session: s });
        if (!d) return;
        await ledger.credit(s, dep.accountId, dep.principalCents + dep.interestCents, { kind: 'deposit_return', description: 'Fixed deposit matured', counterpartyName: 'Harborline deposits' });
      });
      await notify(dep.userId, 'Fixed deposit matured', '$' + fmtMoney(dep.principalCents + dep.interestCents) + ' was returned to your account.');
    } catch (e) { console.error('deposit maturity failed', e.message); }
  }
}
module.exports = { draw, adminOverdraft, fdList, fdOpen, fdBreak, matureDeposits };
