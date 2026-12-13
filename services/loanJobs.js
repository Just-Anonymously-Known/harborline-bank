const Loan = require('../models/Loan');
const Account = require('../models/Account');
const { notify } = require('./notificationService');
const { fmtMoney } = require('../utils/finance');
const ledger = require('./ledgerService');
const L = require('./loanService');

// Runs from backgroundJobs() (the free plan has no cron). Every step claims its work in the database first, so two servers never repeat it.
async function expireOffers() {
  const r = await Loan.find({ kind: 'loan', status: 'offered', offerExpiresAt: { $lt: new Date() } }).limit(50);
  for (const l of r) { const c = await Loan.findOneAndUpdate({ _id: l._id, status: 'offered' }, { status: 'declined', reviewNote: 'Offer expired' }); if (c) await notify(l.userId, 'Loan offer expired', 'Your loan offer was not accepted within 7 days. You can apply again any time.'); }
  return r.length;
}
async function remindersAndFees() {
  const active = await Loan.find({ kind: 'loan', status: 'active', disbursedAt: { $ne: null } }).limit(500);
  let n = 0;
  for (const l of active) {
    const d = L.dueState(l), days = Math.round((d.due - new Date()) / 86400000);
    if (!d.overdue && days <= 3 && l.remindedIdx !== d.index) {
      const c = await Loan.findOneAndUpdate({ _id: l._id, remindedIdx: { $ne: d.index } }, { remindedIdx: d.index });
      if (c) { await notify(l.userId, 'Loan payment due soon', '$' + fmtMoney(l.monthlyCents) + ' is due on ' + d.due.toISOString().slice(0, 10) + (l.autopay ? ' and will be taken automatically.' : '. Pay it on the Loans page.')); n++; }
    }
    if (d.pastGrace && l.lastLateFeeIdx !== d.index && !l.autopay) {
      const fee = L.lateFeeFor(l.monthlyCents);
      const c = await Loan.findOneAndUpdate({ _id: l._id, lastLateFeeIdx: { $ne: d.index }, status: 'active' }, { lastLateFeeIdx: d.index, $inc: { outstandingCents: fee, totalCents: fee, lateFeesCents: fee, lateFeeCount: 1 } });
      if (c) { await notify(l.userId, 'Late fee added', 'Your loan payment is overdue. A late fee of $' + fmtMoney(fee) + ' was added. Pay now to avoid more fees.'); n++; }
    }
  }
  return n;
}
async function autopay() {
  const due = await Loan.find({ kind: 'loan', status: 'active', autopay: true, disbursedAt: { $ne: null } }).limit(200);
  let n = 0;
  for (const l of due) {
    const d = L.dueState(l); if (!d.overdue || l.lastAutopayIdx === d.index) continue;
    const claim = await Loan.findOneAndUpdate({ _id: l._id, lastAutopayIdx: { $ne: d.index }, status: 'active' }, { lastAutopayIdx: d.index });
    if (!claim) continue;
    const amount = Math.min(l.monthlyCents, l.outstandingCents);
    try {
      const checking = await Account.findOne({ userId: l.userId, accountType: 'checking', status: 'active' }).select('_id').lean();
      await ledger.tx(async s => {
        const x = await Loan.findOne({ _id: l._id, status: 'active' }).session(s); if (!x) return;
        await ledger.debit(s, checking._id, amount, { kind: 'loan_repayment', description: 'Automatic loan payment', insufficient: 'Insufficient funds' });
        x.paidCents += amount; x.outstandingCents -= amount; if (x.outstandingCents <= 0) { x.outstandingCents = 0; x.status = 'paid'; } await x.save({ session: s });
      });
      await notify(l.userId, 'Automatic payment taken', '$' + fmtMoney(amount) + ' was taken for your loan.'); n++;
    } catch (e) { await Loan.updateOne({ _id: l._id }, { autopay: false }); await notify(l.userId, 'Automatic payment failed', 'We could not take $' + fmtMoney(amount) + ' (' + (e.status ? e.message : 'please try again') + '). Automatic payments were turned off. Please pay on the Loans page.').catch(() => {}); }
  }
  return n;
}
async function runLoanJobs() {
  await expireOffers().catch(e => console.error('loan offers', e.message));
  await autopay().catch(e => console.error('loan autopay', e.message));
  await remindersAndFees().catch(e => console.error('loan reminders', e.message));
}
module.exports = { runLoanJobs, expireOffers, remindersAndFees, autopay };
