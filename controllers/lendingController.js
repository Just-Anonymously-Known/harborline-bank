const Loan = require('../models/Loan');
const FixedDeposit = require('../models/FixedDeposit');
const User = require('../models/User');
const Account = require('../models/Account');
const { cents, money, fmtMoney } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { recordAdminAction } = require('../services/auditService');
const ledger = require('../services/ledgerService');

const LOAN_APR = () => Number(process.env.LOAN_APR) || 12;
const LOAN_MAX = () => Math.round((Number(process.env.LOAN_MAX) || 50000) * 100);
const OVERDRAFT_FEE = 0.015;
const FD_RATES = { 3: 6, 6: 8, 12: 10 };

function monthlyPayment(principal, apr, n) {
  const r = apr / 1200; if (!r) return Math.ceil(principal / n);
  return Math.ceil(principal * r / (1 - Math.pow(1 + r, -n)));
}
const addMonths = (d, n) => { const x = new Date(d); x.setUTCMonth(x.getUTCMonth() + n); return x; };
function loanView(l) {
  const base = { id: String(l._id), kind: l.kind, status: l.status, principal: money(l.principalCents), apr: l.aprPercent, termMonths: l.termMonths, monthly: money(l.monthlyCents), outstanding: money(l.outstandingCents), paid: money(l.paidCents), total: money(l.totalCents), purpose: l.purpose, reviewNote: l.reviewNote || '', createdAt: l.createdAt, disbursedAt: l.disbursedAt };
  if (l.status === 'active' && l.kind === 'loan' && l.monthlyCents) {
    const idx = Math.min(l.termMonths - 1, Math.floor(l.paidCents / l.monthlyCents));
    const due = addMonths(l.disbursedAt, idx + 1);
    base.nextDueAt = due; base.overdue = due < new Date();
  }
  return base;
}
async function quote(req, res) {
  const amount = cents(req.query.amount), n = Number(req.query.months);
  if (!amount || !(n >= 3 && n <= 60)) return res.status(400).json({ error: 'Choose an amount and a term from 3 to 60 months.' });
  const m = monthlyPayment(amount, LOAN_APR(), n);
  res.json({ apr: LOAN_APR(), monthly: money(m), total: money(m * n), interest: money(m * n - amount) });
}
async function listMine(req, res) {
  const uid = req.session.user.id;
  const [loans, user] = await Promise.all([Loan.find({ userId: uid }).sort({ createdAt: -1 }).limit(30).lean(), User.findById(uid).select('overdraftLimitCents kycStatus').lean()]);
  const used = loans.filter(l => l.kind === 'overdraft' && l.status === 'active').reduce((s, l) => s + l.outstandingCents, 0);
  res.json({ loans: loans.map(loanView), apr: LOAN_APR(), maxAmount: money(LOAN_MAX()), overdraft: { limit: money(user.overdraftLimitCents || 0), used: money(used), available: money(Math.max(0, (user.overdraftLimitCents || 0) - used)), feePercent: OVERDRAFT_FEE * 100 }, kycRequired: String(process.env.LOAN_REQUIRE_KYC || 'off').toLowerCase() === 'on' && user.kycStatus !== 'approved' });
}
async function apply(req, res) {
  const uid = req.session.user.id;
  const amount = cents(req.body.amount), n = Number(req.body.termMonths);
  const purpose = String(req.body.purpose || '').trim().slice(0, 120);
  if (!amount || amount < 10000 || amount > LOAN_MAX()) return res.status(400).json({ error: 'Loans are from $100 to $' + fmtMoney(LOAN_MAX()) + '.' });
  if (!Number.isInteger(n) || n < 3 || n > 60) return res.status(400).json({ error: 'Choose a term from 3 to 60 months.' });
  if (purpose.length < 3) return res.status(400).json({ error: 'Tell us what the loan is for.' });
  const user = await User.findById(uid).select('kycStatus');
  if (String(process.env.LOAN_REQUIRE_KYC || 'off').toLowerCase() === 'on' && user.kycStatus !== 'approved') return res.status(403).json({ error: 'Verify your identity in Security before applying for a loan.' });
  if (await Loan.countDocuments({ userId: uid, kind: 'loan', status: { $in: ['pending', 'active'] } })) return res.status(400).json({ error: 'You already have a loan that is pending or being repaid.' });
  const m = monthlyPayment(amount, LOAN_APR(), n);
  const loan = await Loan.create({ userId: uid, kind: 'loan', principalCents: amount, aprPercent: LOAN_APR(), termMonths: n, monthlyCents: m, totalCents: m * n, outstandingCents: m * n, purpose });
  await notify(uid, 'Loan application received', 'We are reviewing your $' + fmtMoney(amount) + ' loan application.');
  res.status(201).json({ message: 'Application sent. We will review it and let you know.', loan: loanView(loan) });
}
async function repay(req, res) {
  const uid = req.session.user.id;
  let amount = cents(req.body.amount);
  if (!amount) return res.status(400).json({ error: 'Enter an amount.' });
  const loan = await Loan.findOne({ _id: String(req.params.id), userId: uid, status: 'active' });
  if (!loan) return res.status(404).json({ error: 'Loan not found.' });
  amount = Math.min(amount, loan.outstandingCents);
  const checking = await Account.findOne({ userId: uid, accountType: 'checking' }).select('_id').lean();
  const result = await ledger.tx(async s => {
    const l = await Loan.findOne({ _id: loan._id, status: 'active' }).session(s);
    if (!l || l.outstandingCents < amount) throw ledger.fail(400, 'This loan was already paid.');
    await ledger.debit(s, checking._id, amount, { kind: 'loan_repayment', description: (l.kind === 'overdraft' ? 'Overdraft repayment' : 'Loan repayment'), insufficient: 'Insufficient funds for this payment.' });
    l.outstandingCents -= amount; l.paidCents += amount;
    if (l.outstandingCents <= 0) l.status = 'paid';
    await l.save({ session: s });
    return l;
  });
  await notify(uid, result.status === 'paid' ? 'Loan fully repaid' : 'Repayment received', '$' + fmtMoney(amount) + ' was applied to your ' + (loan.kind === 'overdraft' ? 'overdraft' : 'loan') + '.');
  res.json({ message: result.status === 'paid' ? 'Paid in full. Thank you.' : 'Payment of $' + fmtMoney(amount) + ' received.', loan: loanView(result) });
}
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

// --- admin ---
async function adminList(req, res) {
  const status = ['pending', 'active', 'paid', 'declined'].includes(req.query.status) ? req.query.status : 'pending';
  const items = await Loan.find({ status, kind: 'loan' }).sort({ createdAt: -1 }).limit(100).populate('userId', 'name email kycStatus overdraftLimitCents').lean();
  res.json({ items: items.map(l => ({ ...loanView(l), userId: String(l.userId?._id || ''), name: l.userId?.name || '—', email: l.userId?.email || '—', kyc: l.userId?.kycStatus || 'none' })) });
}
async function adminDecide(req, res) {
  const decision = req.body.decision;
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Choose approve or reject.' });
  const loan = await Loan.findOneAndUpdate({ _id: String(req.params.id), status: 'pending' }, { status: decision === 'approve' ? 'active' : 'declined', reviewNote: req.auditReason }, { new: true });
  if (!loan) return res.status(404).json({ error: 'Already decided or not found.' });
  if (decision === 'approve') {
    try {
      const checking = await Account.findOne({ userId: loan.userId, accountType: 'checking', status: 'active' }).select('_id').lean();
      if (!checking) throw ledger.fail(400, 'The customer has no active checking account.');
      await ledger.tx(s => ledger.credit(s, checking._id, loan.principalCents, { kind: 'loan_disbursement', description: 'Loan from Harborline', counterpartyName: 'Harborline lending' }));
      await Loan.updateOne({ _id: loan._id }, { disbursedAt: new Date(), accountId: checking._id });
    } catch (e) { await Loan.updateOne({ _id: loan._id }, { status: 'pending' }); throw e; }
    await notify(loan.userId, 'Loan approved', 'Your loan of $' + fmtMoney(loan.principalCents) + ' was approved and added to your checking account.');
  } else await notify(loan.userId, 'Loan application update', 'We could not approve your loan: ' + req.auditReason);
  await recordAdminAction(req, 'loan_decision', String(loan._id), { decision, amount: money(loan.principalCents) });
  res.json({ message: decision === 'approve' ? 'Loan approved and paid out.' : 'Loan declined.' });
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
module.exports = { quote, listMine, apply, repay, draw, adminList, adminDecide, adminOverdraft, fdList, fdOpen, fdBreak, matureDeposits };
