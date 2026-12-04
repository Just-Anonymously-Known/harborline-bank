const mongoose = require('mongoose');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const { notify } = require('./notificationService');
const { fmtMoney } = require('../utils/finance');

function apy() { const n = Number(process.env.SAVINGS_APY); return Number.isFinite(n) && n >= 0 && n <= 50 ? n : 4; }
// Credits one month of simulated interest to each savings account that has not had this month's yet.
async function creditMonthlyInterest({ limit = 200 } = {}) {
  const month = new Date().toISOString().slice(0, 7);
  const monthly = apy() / 100 / 12;
  let credited = 0;
  for (let i = 0; i < limit; i++) {
    const claimed = await Account.findOneAndUpdate({ accountType: 'savings', status: 'active', balanceCents: { $gte: 100 }, lastInterestMonth: { $ne: month } }, { $set: { lastInterestMonth: month } }, { new: false });
    if (!claimed) break;
    const interest = Math.floor(claimed.balanceCents * monthly);
    if (interest < 1) continue;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const acct = await Account.findById(claimed._id).session(session);
        acct.balanceCents += interest;
        await acct.save({ session });
        await LedgerEntry.create([{ transferGroup: 'interest-' + month + '-' + acct._id, accountId: acct._id, kind: 'interest', amountCents: interest, balanceAfterCents: acct.balanceCents, description: 'Savings interest ' + month, category: 'Other' }], { session });
        await notify(acct.userId, 'Interest earned', '$' + fmtMoney(interest) + ' interest was added to your savings.', session);
      });
      credited++;
    } catch (e) { console.error('interest failed', e.message); await Account.updateOne({ _id: claimed._id }, { $set: { lastInterestMonth: claimed.lastInterestMonth || '' } }); }
    finally { await session.endSession(); }
  }
  return { month, credited, apy: apy() };
}
module.exports = { creditMonthlyInterest, apy };
