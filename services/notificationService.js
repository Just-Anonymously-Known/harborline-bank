const Notification = require('../models/Notification');

function notify(userId, title, message, session) {
  const item = { userId, title, message: String(message).slice(0, 300) };
  const made = session ? Notification.create([item], { session }) : Notification.create(item);
  // Also push to the customer's devices (no-op unless VAPID keys are set). Never blocks or breaks the caller.
  Promise.resolve(made).then(() => { try { return require('./pushService').sendPush(userId, title, item.message); } catch (e) {} }).catch(() => {});
  return made;
}

// Tell the customer when a single payment is at or above the amount they chose in Settings.
async function spendingAlert(userId, amountCents, label) {
  try {
    const User = require('../models/User');
    const user = await User.findById(userId).select('settings transactionAlerts email isDemo').lean();
    const limit = user?.settings?.spendAlertCents || 0;
    if (!limit || amountCents < limit) return;
    const { fmtMoney } = require('../utils/finance');
    const msg = '$' + fmtMoney(amountCents) + ' - ' + label + '. This is above your alert amount of $' + fmtMoney(limit) + '.';
    await notify(userId, 'Large payment alert', msg);
    if (user.transactionAlerts !== false) await require('./emailAlertService').sendTransactionAlert(userId, 'Large payment alert', msg);
  } catch (e) { console.error('spending alert', e.message); }
}

module.exports = { notify, spendingAlert };
