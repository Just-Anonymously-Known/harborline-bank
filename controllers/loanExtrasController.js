const Loan = require('../models/Loan');
const User = require('../models/User');
const { cents, money, fmtMoney } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { recordAdminAction } = require('../services/auditService');
const L = require('../services/loanService');
const C = require('./loanController');

const HOLIDAY_FEE = () => Math.round((Number(process.env.LOAN_HOLIDAY_FEE) || 10) * 100);
const SIMPLE = ['employed', 'self_employed', 'student', 'retired', 'unemployed'];

/* ---- 1. Pre-check: a quick "would I likely be approved?" that saves nothing ---- */
async function precheck(req, res) {
  const uid = req.session.user.id, q = req.query;
  const amount = cents(q.amount), n = Number(q.months), type = L.TYPES[q.type] ? q.type : 'personal';
  const income = cents(q.income), expenses = q.expenses === '' || q.expenses === undefined ? 0 : cents(q.expenses);
  if (!amount || amount < 10000 || amount > C.LOAN_MAX()) return res.status(400).json({ error: 'Enter an amount from $100 to $' + fmtMoney(C.LOAN_MAX()) + '.' });
  if (!(n >= 3 && n <= 60)) return res.status(400).json({ error: 'Choose a term from 3 to 60 months.' });
  if (!income || expenses === null) return res.status(400).json({ error: 'Enter your monthly income and expenses.' });
  const emp = SIMPLE.includes(q.employment) ? q.employment : 'employed';
  const apr = L.aprFor(type), monthly = L.monthlyPayment(amount, apr, n);
  const a = { employmentStatus: emp, monthlyIncomeCents: income, monthlyExpensesCents: expenses };
  const r = L.assess(await C.inputsFor(uid, a, amount, monthly, false, 0));
  // Largest amount whose payment stays at or under 30% of spare income, for this term.
  const spare = Math.max(0, income - expenses), cap = Math.floor(spare * 0.3);
  let affordable = 0; if (cap > 0) { let lo = 0, hi = C.LOAN_MAX(); while (hi - lo > 100) { const mid = Math.floor((lo + hi) / 2); (L.monthlyPayment(mid, apr, n) <= cap ? (lo = mid) : (hi = mid)); } affordable = Math.floor(lo / 100) * 100; }
  const band = r.recommendation === 'approve' ? 'likely' : r.recommendation === 'review' ? 'possible' : 'unlikely';
  res.json({ band, score: r.score, monthly: money(monthly), apr, reasons: r.reasons, comfortableAmount: money(affordable), note: 'This is only a guide. It does not affect your record and is not a promise of approval.' });
}

/* ---- 3a. Payment holiday: skip one month, for a fee ---- */
async function holidayRequest(req, res) {
  const uid = req.session.user.id, reason = C.clean(req.body.reason, 200);
  if (reason.length < 5) return res.status(400).json({ error: 'Tell us briefly why you need a break.' });
  const l = C.isId(req.params.id) && await Loan.findOne({ _id: req.params.id, userId: uid, kind: 'loan', status: 'active' });
  if (!l) return res.status(404).json({ error: 'Loan not found.' });
  if (l.holiday?.status === 'pending') return res.status(400).json({ error: 'You already have a request waiting for review.' });
  if ((l.holidaysTaken || 0) >= 1) return res.status(400).json({ error: 'A loan can have one payment holiday.' });
  if (L.installmentsPaid(l.paidCents, l.monthlyCents) < 2) return res.status(400).json({ error: 'You can ask for a holiday after two payments.' });
  if (L.dueState(l).overdue) return res.status(400).json({ error: 'Bring the loan up to date first.' });
  l.holiday = { status: 'pending', reason, requestedAt: new Date() }; await l.save();
  await notify(uid, 'Payment holiday requested', 'We are reviewing your request to skip one payment. A fee of $' + fmtMoney(HOLIDAY_FEE()) + ' applies if approved.');
  res.json({ message: 'Request sent. A fee of $' + fmtMoney(HOLIDAY_FEE()) + ' applies if it is approved.' });
}

/* ---- 3b. Top-up: borrow more, and the old loan is settled from the new money ---- */
async function topUp(req, res) {
  const uid = req.session.user.id, amount = cents(req.body.amount), n = Number(req.body.termMonths) || 12;
  const old = C.isId(req.params.id) && await Loan.findOne({ _id: req.params.id, userId: uid, kind: 'loan', status: 'active' });
  if (!old) return res.status(404).json({ error: 'Loan not found.' });
  if (L.dueState(old).overdue) return res.status(400).json({ error: 'Bring the loan up to date before topping it up.' });
  if (L.installmentsPaid(old.paidCents, old.monthlyCents) < 3) return res.status(400).json({ error: 'You can top up after three payments.' });
  if (await Loan.countDocuments({ userId: uid, kind: 'loan', status: { $in: ['pending', 'offered'] } })) return res.status(400).json({ error: 'Finish your open application first.' });
  const owed = L.payoff(old).amountCents;
  if (!amount || amount < owed + 5000 || amount > C.LOAN_MAX()) return res.status(400).json({ error: 'A top-up must be at least $50 more than the $' + fmtMoney(owed) + ' needed to settle your current loan, and at most $' + fmtMoney(C.LOAN_MAX()) + '.' });
  if (!(n >= 3 && n <= 60)) return res.status(400).json({ error: 'Choose a term from 3 to 60 months.' });
  const apr = L.aprFor(old.loanType), monthly = L.monthlyPayment(amount, apr, n);
  const a = old.application || {};
  const assessment = L.assess(await C.inputsFor(uid, { employmentStatus: a.employmentStatus, monthlyIncomeCents: a.monthlyIncomeCents, monthlyExpensesCents: a.monthlyExpensesCents }, amount, monthly, false, 0));
  const loan = await Loan.create({ userId: uid, kind: 'loan', loanType: old.loanType, principalCents: amount, requestedCents: amount, aprPercent: apr, termMonths: n, monthlyCents: monthly, totalCents: monthly * n, outstandingCents: monthly * n, purpose: ('Top-up of earlier loan').slice(0, 120), application: a, assessment, topUpOfLoanId: old._id });
  await notify(uid, 'Top-up request received', 'We are reviewing your request for $' + fmtMoney(amount) + '. If approved, $' + fmtMoney(owed) + ' settles your current loan and you receive the rest.');
  res.status(201).json({ message: 'Top-up request sent. If approved you will get an offer to accept.', loan: C.view(loan), settles: money(owed), youReceive: money(amount - owed) });
}

/* ---- admin: holiday queue ---- */
async function holidayList(req, res) {
  const items = await Loan.find({ kind: 'loan', status: 'active', 'holiday.status': 'pending' }).sort({ 'holiday.requestedAt': 1 }).limit(100).populate('userId', 'name email').lean();
  res.json({ fee: money(HOLIDAY_FEE()), items: items.map(l => ({ id: String(l._id), name: l.userId?.name, email: l.userId?.email, principal: money(l.principalCents), outstanding: money(l.outstandingCents), monthly: money(l.monthlyCents), reason: l.holiday.reason, requestedAt: l.holiday.requestedAt })) });
}
async function holidayDecide(req, res) {
  const approve = req.body.decision === 'approve';
  if (!approve && req.body.decision !== 'reject') return res.status(400).json({ error: 'Choose approve or reject.' });
  const fee = HOLIDAY_FEE();
  const filter = { _id: C.isId(req.params.id) ? req.params.id : null, kind: 'loan', status: 'active', 'holiday.status': 'pending' };
  const cur = await Loan.findOne(filter);
  if (!cur) return res.status(404).json({ error: 'Request already handled or not found.' });
  const upd = approve
    ? { $set: { 'holiday.status': 'approved', 'holiday.decidedAt': new Date(), 'holiday.note': req.auditReason, disbursedAt: L.addMonths(cur.disbursedAt, 1) }, $inc: { holidaysTaken: 1, lateFeesCents: fee, outstandingCents: fee, totalCents: fee } }
    : { $set: { 'holiday.status': 'rejected', 'holiday.decidedAt': new Date(), 'holiday.note': req.auditReason } };
  const done = await Loan.findOneAndUpdate({ ...filter }, upd, { new: true });
  if (!done) return res.status(404).json({ error: 'Request already handled.' });
  await notify(cur.userId, approve ? 'Payment holiday approved' : 'Payment holiday not approved', approve ? 'Your next payment moves back one month. A fee of $' + fmtMoney(fee) + ' was added to your loan.' : 'We could not approve the break: ' + req.auditReason);
  await recordAdminAction(req, 'loan_holiday', String(cur._id), { decision: req.body.decision });
  res.json({ message: approve ? 'Approved. Due dates moved one month and the fee was added.' : 'Request declined.' });
}

/* ---- 2. Collections: overdue loans with notes and promises to pay ---- */
async function overdueList(req, res) {
  const active = await Loan.find({ kind: 'loan', status: 'active', disbursedAt: { $ne: null } }).populate('userId', 'name email').lean();
  const rows = active.map(l => ({ l, d: L.dueState(l) })).filter(x => x.d.overdue && x.d.daysLate >= 1).sort((a, b) => b.d.daysLate - a.d.daysLate);
  res.json({ items: rows.map(({ l, d }) => ({ id: String(l._id), name: l.userId?.name, email: l.userId?.email, daysLate: d.daysLate, pastGrace: d.pastGrace, monthly: money(l.monthlyCents), outstanding: money(l.outstandingCents), lateFees: money(l.lateFeesCents || 0), status: l.collection?.status || 'none', promiseAt: l.collection?.promiseAt || null, lastChaseAt: l.collection?.lastChaseAt || null, notes: (l.collection?.notes || []).slice(-5) })) });
}
async function collectionAct(req, res) {
  const note = C.clean(req.body.note, 300), remind = req.body.remind === true || req.body.remind === 'true';
  let promiseAt = null;
  if (req.body.promiseAt) { promiseAt = new Date(req.body.promiseAt); if (isNaN(promiseAt) || promiseAt < new Date(Date.now() - 86400000) || promiseAt > new Date(Date.now() + 60 * 86400000)) return res.status(400).json({ error: 'Choose a promise date within the next 60 days.' }); }
  if (!note && !remind && !promiseAt && !req.body.resolve) return res.status(400).json({ error: 'Add a note, a promise date, or send a reminder.' });
  const l = C.isId(req.params.id) && await Loan.findOne({ _id: req.params.id, kind: 'loan', status: 'active' });
  if (!l) return res.status(404).json({ error: 'Loan not found.' });
  l.collection = l.collection || { notes: [] };
  const by = req.session.user.email || 'admin';
  if (note) l.collection.notes.push({ at: new Date(), by, text: note });
  if (promiseAt) { l.collection.promiseAt = promiseAt; l.collection.status = 'promised'; } else if (l.collection.status === 'none') l.collection.status = 'following_up';
  if (req.body.resolve) l.collection.status = 'resolved';
  if (remind) {
    l.collection.lastChaseAt = new Date();
    await notify(l.userId, 'Your loan payment is overdue', 'A payment of $' + fmtMoney(l.monthlyCents) + ' is overdue. Please pay from the Loans page to avoid more late fees.');
  }
  await l.save();
  await recordAdminAction(req, 'loan_collection', String(l._id), { remind, promise: !!promiseAt });
  res.json({ message: remind ? 'Reminder sent and note saved.' : 'Saved.' });
}

module.exports = { precheck, holidayRequest, topUp, holidayList, holidayDecide, overdueList, collectionAct };
