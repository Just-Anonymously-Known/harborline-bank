const crypto = require('crypto');
const mongoose = require('mongoose');
const ScheduledTransfer = require('../models/ScheduledTransfer');
const Account = require('../models/Account');
const User = require('../models/User');
const LedgerEntry = require('../models/LedgerEntry');
const { money, fmtMoney } = require('../utils/finance');
const { notify } = require('./notificationService');
const { queueEntryAlert } = require('./fundingReceiptService');

async function processDueTransfers() {
  const now = new Date();
  const recoverBefore = new Date(now.getTime() - 5 * 60 * 1000);
  for (let count = 0; count < 10; count++) {
    const scheduled = await ScheduledTransfer.findOneAndUpdate({
      $or: [
        { status: 'scheduled', scheduledAt: { $lte: now } },
        { status: 'processing', processingAt: { $lte: recoverBefore } }
      ]
    }, { $set: { status: 'processing', processingAt: now } }, { new: true, sort: { scheduledAt: 1 } });
    if (!scheduled) break;
    let outEntryId, inEntryId, completed = false;
    const dbSession = await mongoose.startSession();
    try {
      await dbSession.withTransaction(async () => {
        const job = await ScheduledTransfer.findOne({ _id: scheduled._id, status: 'processing' }).session(dbSession);
        if (!job) return;
        const accounts = await Account.find({ _id: { $in: [job.fromAccountId, job.toAccountId] } }).sort({ _id: 1 }).session(dbSession);
        const byId = new Map(accounts.map(account => [String(account._id), account]));
        const from = byId.get(String(job.fromAccountId)), to = byId.get(String(job.toAccountId));
        const owner = await User.findById(job.userId).session(dbSession);
        const recipient = to ? await User.findOne({ _id: to.userId, verified: true }).session(dbSession) : null;
        if (!from || !to || !owner || !recipient || from.status !== 'active' || to.status !== 'active') throw new Error('An account is unavailable or frozen.');
        if (from.balanceCents < job.amountCents) throw new Error('Insufficient funds on the scheduled date.');
        const accountIds = await Account.find({ userId: owner._id }).distinct('_id').session(dbSession);
        const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
        const totals = await LedgerEntry.aggregate([
          { $match: { accountId: { $in: accountIds }, kind: 'transfer_out', createdAt: { $gte: dayStart } } },
          { $group: { _id: null, total: { $sum: '$amountCents' } } }
        ]).session(dbSession);
        const limit = owner.dailyTransferLimitCents || require('../utils/finance').DEFAULT_DAILY_LIMIT_CENTS;
        if (owner.perTransferLimitCents > 0 && job.amountCents > owner.perTransferLimitCents) throw new Error('The scheduled transfer exceeds the per-transaction limit.');
        if ((totals[0]?.total || 0) + job.amountCents > limit) throw new Error('The scheduled transfer exceeds the daily transfer limit.');
        from.balanceCents -= job.amountCents; to.balanceCents += job.amountCents;
        await from.save({ session: dbSession }); await to.save({ session: dbSession });
        const transferGroup = crypto.randomUUID();
        const created = await LedgerEntry.create([
          { transferGroup, accountId: from._id, counterpartyAccountId: to._id, counterpartyName: recipient.name, kind: 'transfer_out', amountCents: job.amountCents, balanceAfterCents: from.balanceCents, description: job.memo, category: job.category },
          { transferGroup, accountId: to._id, counterpartyAccountId: from._id, counterpartyName: owner.name, kind: 'transfer_in', amountCents: job.amountCents, balanceAfterCents: to.balanceCents, description: job.memo, category: job.category }
        ], { session: dbSession, ordered: true });
        outEntryId = created[0]._id; inEntryId = created[1]._id;
        job.status = 'completed'; job.processingAt = undefined; await job.save({ session: dbSession });
        if (job.repeat === 'weekly' || job.repeat === 'monthly') {
          const next = new Date(job.scheduledAt);
          if (job.repeat === 'weekly') next.setUTCDate(next.getUTCDate() + 7); else next.setUTCMonth(next.getUTCMonth() + 1);
          while (next.getTime() <= Date.now()) { if (job.repeat === 'weekly') next.setUTCDate(next.getUTCDate() + 7); else next.setUTCMonth(next.getUTCMonth() + 1); }
          await ScheduledTransfer.create([{ userId: job.userId, fromAccountId: job.fromAccountId, toAccountId: job.toAccountId, amountCents: job.amountCents, memo: job.memo, category: job.category, scheduledAt: next, repeat: job.repeat }], { session: dbSession });
        }
        completed = true;
        await notify(owner._id, 'Scheduled transfer sent', `$${fmtMoney(job.amountCents)} sent to ${recipient.name}.`, dbSession);
        await notify(recipient._id, 'Transfer received', `$${fmtMoney(job.amountCents)} received from ${owner.name}.`, dbSession);
      });
      if (completed) {
        queueEntryAlert(outEntryId);
        queueEntryAlert(inEntryId);
      }
    } catch (error) {
      const failed = String(error.message || 'The scheduled transfer could not be completed.').slice(0, 160);
      await ScheduledTransfer.updateOne({ _id: scheduled._id, status: 'processing' }, { $set: { status: 'failed', failureReason: failed }, $unset: { processingAt: 1 } });
    } finally { await dbSession.endSession(); }
  }
}

async function sendReminders() {
  const { sendMail } = require('./emailService');
  const { renderEmail } = require('./emailTemplates');
  const soon = new Date(Date.now() + 26 * 3600 * 1000);
  const due = await ScheduledTransfer.find({ status: 'scheduled', scheduledAt: { $lte: soon, $gt: new Date() }, remindedAt: { $exists: false } }).limit(20);
  for (const job of due) {
    const claimed = await ScheduledTransfer.findOneAndUpdate({ _id: job._id, remindedAt: { $exists: false } }, { $set: { remindedAt: new Date() } });
    if (!claimed) continue;
    try {
      const user = await User.findOne({ _id: job.userId, verified: true });
      if (!user) continue;
      const when = job.scheduledAt.toUTCString();
      await notify(user._id, 'Payment due soon', '$' + fmtMoney(job.amountCents) + ' (' + job.memo + ') is scheduled for ' + when + '.');
      if (user.transactionAlerts !== false) await sendMail({ to: user.email, subject: '[Harborline] Scheduled payment reminder', text: 'Your scheduled transfer of $' + fmtMoney(job.amountCents) + ' (' + job.memo + ') will go out on ' + when + '. Make sure your balance covers it.', html: renderEmail({ title: 'Scheduled payment reminder', intro: 'Your scheduled transfer of $' + fmtMoney(job.amountCents) + ' (' + job.memo + ') will go out on ' + when + '. Make sure your balance covers it.' }) });
    } catch (e) { console.error('reminder failed', e.message); }
  }
}

let lastHeavy = 0;
async function backgroundJobs() {
  await processDueTransfers();
  if (Date.now() - lastHeavy < 10 * 60 * 1000) return;
  lastHeavy = Date.now();
  await sendReminders().catch(e => console.error('reminders', e.message));
  await require('./demoService').purgeOldVisitors().catch(e => console.error('demo purge', e.message));
  await require('../controllers/opsController').runScheduledReport().catch(e => console.error('report', e.message));
  await require('./loanJobs').runLoanJobs();
  await require('./automationService').runGoalAutosave().catch(e => console.error('autosave', e.message));
  await require('./automationService').sendCardDueReminders().catch(e => console.error('card due', e.message));
  await require('../controllers/lendingController').matureDeposits().catch(e => console.error('deposits', e.message));
  if (process.env.SAVINGS_INTEREST === 'on') await require('./interestService').creditMonthlyInterest({ limit: 100 }).catch(e => console.error('interest', e.message));
}

module.exports = { processDueTransfers, sendReminders, backgroundJobs };
