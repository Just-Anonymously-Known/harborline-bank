const SavingsGoal = require('../models/SavingsGoal');
const Account = require('../models/Account');
const Card = require('../models/Card');
const User = require('../models/User');
const LedgerEntry = require('../models/LedgerEntry');
const { notify } = require('./notificationService');
const { fmtMoney } = require('../utils/finance');
const ledger = require('./ledgerService');

function nextDate(from, every) { const d = new Date(from); if (every === 'weekly') d.setUTCDate(d.getUTCDate() + 7); else d.setUTCMonth(d.getUTCMonth() + 1); return d; }

// Goals with auto-save: claim each due goal first (so two requests never run it twice), then move the money.
async function runGoalAutosave(limit = 50) {
  let done = 0;
  for (let i = 0; i < limit; i++) {
    const now = new Date();
    const goal = await SavingsGoal.findOne({ autoEvery: { $in: ['weekly', 'monthly'] }, autoCents: { $gt: 0 }, status: 'active', nextAutoAt: { $lte: now } });
    if (!goal) break;
    const claimed = await SavingsGoal.findOneAndUpdate({ _id: goal._id, nextAutoAt: goal.nextAutoAt }, { $set: { nextAutoAt: nextDate(now, goal.autoEvery) } });
    if (!claimed) continue;
    const amount = Math.min(goal.autoCents, Math.max(0, goal.targetCents - goal.savedCents));
    try {
      await ledger.tx(async s => {
        const g = await SavingsGoal.findById(goal._id).session(s);
        if (!g || g.status !== 'active') return;
        const chk = await Account.findOne({ userId: g.userId, accountType: 'checking' }).session(s);
        if (!chk || chk.status !== 'active' || chk.balanceCents < amount || amount <= 0) throw ledger.fail(400, 'Not enough in checking');
        chk.balanceCents -= amount; await chk.save({ session: s });
        g.savedCents += amount; if (g.savedCents >= g.targetCents) g.status = 'complete'; await g.save({ session: s });
        await LedgerEntry.create([{ transferGroup: 'goal-auto-' + g._id + '-' + Date.now(), accountId: chk._id, kind: 'goal_contribution', amountCents: amount, balanceAfterCents: chk.balanceCents, description: 'Auto-save for ' + g.name, category: 'Other' }], { session: s });
      });
      await notify(goal.userId, 'Auto-save done', '$' + fmtMoney(amount) + ' moved to ' + goal.name + '.');
      done++;
    } catch (e) { await notify(goal.userId, 'Auto-save skipped', 'We could not move $' + fmtMoney(goal.autoCents) + ' to ' + goal.name + ': ' + (e.status ? e.message : 'try again later') + '.').catch(() => {}); }
  }
  return done;
}

// Credit card: minimum payment and due date (25th). Pure so it can be tested.
function cardDue(balanceCents, now = new Date()) {
  const minimum = balanceCents <= 0 ? 0 : Math.min(balanceCents, Math.max(2500, Math.round(balanceCents * 0.05)));
  let due = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 25));
  if (now.getUTCDate() > 25) due = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 25));
  return { minimumCents: minimum, dueDate: due, dueKey: due.toISOString().slice(0, 7) };
}
async function sendCardDueReminders() {
  const now = new Date();
  const soon = new Date(now.getTime() + 3 * 86400000);
  const { dueKey, dueDate, minimumCents } = cardDue(1, now);
  if (dueDate > soon) return 0;
  const cards = await Card.find({ cardType: 'credit', balanceCents: { $gt: 0 }, dueRemindedFor: { $ne: dueKey } }).limit(200);
  let n = 0;
  for (const c of cards) {
    const { minimumCents: m } = cardDue(c.balanceCents, now);
    const claimed = await Card.findOneAndUpdate({ _id: c._id, dueRemindedFor: { $ne: dueKey } }, { dueRemindedFor: dueKey });
    if (!claimed) continue;
    await notify(c.userId, 'Credit card payment due', 'Minimum payment $' + fmtMoney(m) + ' is due ' + dueDate.toISOString().slice(0, 10) + '.').catch(() => {});
    n++;
  }
  return n;
}
// Round-up: move the spare change from a purchase into savings, inside the purchase's transaction.
async function roundUp(session, userId, checking, amountCents) {
  const u = await User.findById(userId).select('settings').session(session).lean();
  if (!u?.settings?.roundUp) return 0;
  const spare = (100 - (amountCents % 100)) % 100;
  if (!spare || checking.balanceCents < spare) return 0;
  const sav = await Account.findOne({ userId, accountType: 'savings', status: 'active' }).session(session);
  if (!sav) return 0;
  checking.balanceCents -= spare; await checking.save({ session });
  sav.balanceCents += spare; await sav.save({ session });
  const group = 'roundup-' + Date.now();
  await LedgerEntry.create([
    { transferGroup: group, accountId: checking._id, counterpartyAccountId: sav._id, counterpartyName: 'Savings', kind: 'transfer_out', amountCents: spare, balanceAfterCents: checking.balanceCents, description: 'Round-up to savings', category: 'Transfer' },
    { transferGroup: group, accountId: sav._id, counterpartyAccountId: checking._id, counterpartyName: 'Checking', kind: 'transfer_in', amountCents: spare, balanceAfterCents: sav.balanceCents, description: 'Round-up from purchase', category: 'Transfer' }
  ], { session, ordered: true });
  return spare;
}
module.exports = { runGoalAutosave, cardDue, sendCardDueReminders, roundUp, nextDate };
