const User = require('../models/User');
const Account = require('../models/Account');
const Beneficiary = require('../models/Beneficiary');
const Budget = require('../models/Budget');
const SavingsGoal = require('../models/SavingsGoal');
const Passkey = require('../models/Passkey');
const LedgerEntry = require('../models/LedgerEntry');
const SupportTicket = require('../models/SupportTicket');
const { cents, money } = require('../utils/finance');

async function getSettings(req, res) {
  const u = await User.findById(req.session.user.id).select('settings emailOptIn transactionAlerts isDemo').lean();
  res.json({ settings: { spendAlert: u.settings?.spendAlertCents ? money(u.settings.spendAlertCents) : '', signInAlerts: u.settings?.signInAlerts !== false, emailOptIn: Boolean(u.emailOptIn), transactionAlerts: u.transactionAlerts !== false, roundUp: Boolean(u.settings?.roundUp) }, demo: Boolean(u.isDemo) });
}
async function saveSettings(req, res) {
  const b = req.body || {}; const update = {};
  if (typeof b.signInAlerts === 'boolean') update['settings.signInAlerts'] = b.signInAlerts;
  if (typeof b.roundUp === 'boolean') update['settings.roundUp'] = b.roundUp;
  if (typeof b.emailOptIn === 'boolean') update.emailOptIn = b.emailOptIn;
  if (typeof b.transactionAlerts === 'boolean') update.transactionAlerts = b.transactionAlerts;
  if (b.spendAlert !== undefined) {
    const raw = String(b.spendAlert).trim();
    if (raw === '') update['settings.spendAlertCents'] = 0;
    else { const c = cents(raw); if (!c) return res.status(400).json({ error: 'Enter a valid alert amount, or leave it empty for none.' }); update['settings.spendAlertCents'] = c; }
  }
  if (!Object.keys(update).length) return res.status(400).json({ error: 'Nothing to save.' });
  await User.findByIdAndUpdate(req.session.user.id, { $set: update });
  res.json({ message: 'Settings saved.' });
}

async function checklist(req, res) {
  const id = req.session.user.id;
  const u = await User.findById(id).select('txPinSetAt totpEnabled onboarding settings').lean();
  const [passkeys, bens, budgets, goals, accts] = await Promise.all([Passkey.countDocuments({ userId: id }), Beneficiary.countDocuments({ userId: id }), Budget.countDocuments({ userId: id, limitCents: { $gt: 0 } }), SavingsGoal.countDocuments({ userId: id }), Account.find({ userId: id }).distinct('_id')]);
  const sent = await LedgerEntry.countDocuments({ accountId: { $in: accts }, kind: 'transfer_out' });
  const items = [
    { id: 'pin', label: 'Set your transaction PIN', done: Boolean(u.txPinSetAt), go: 'security' },
    { id: 'secure', label: 'Turn on fingerprint or an authenticator app', done: Boolean(u.totpEnabled || passkeys), go: 'security' },
    { id: 'recipient', label: 'Save a recipient', done: bens > 0, go: 'send' },
    { id: 'budget', label: 'Set a spending budget', done: budgets > 0, go: 'insights' },
    { id: 'goal', label: 'Create a savings goal', done: goals > 0, go: 'savings' },
    { id: 'alerts', label: 'Choose your alert amount', done: Boolean(u.settings?.spendAlertCents), go: 'settings' },
    { id: 'send', label: 'Send your first transfer', done: sent > 0, go: 'send' }
  ];
  res.json({ items, done: items.filter(i => i.done).length, total: items.length });
}

async function dispute(req, res) {
  const entry = await LedgerEntry.findById(String(req.body?.entryId || '')).lean().catch(() => null);
  const accts = await Account.find({ userId: req.session.user.id }).distinct('_id');
  if (!entry || !accts.some(a => String(a) === String(entry.accountId))) return res.status(404).json({ error: 'Transaction not found.' });
  const reasons = ['I did not make this payment', 'Wrong amount', 'Charged twice', 'I did not receive the service', 'Other'];
  const reason = reasons.includes(req.body?.reason) ? req.body.reason : 'Other';
  const details = String(req.body?.details || '').trim().slice(0, 2000);
  if (details.length < 10) return res.status(400).json({ error: 'Please describe the problem in at least 10 characters.' });
  const user = await User.findById(req.session.user.id).select('email name').lean();
  const ref = String(entry._id).slice(-8).toUpperCase();
  const ticket = await SupportTicket.create({ userId: req.session.user.id, email: user.email, name: user.name, subject: 'Payment dispute ' + ref, category: 'Transfer issue', priority: 'high', message: 'Reason: ' + reason + '\nTransaction: ' + ref + ' (' + entry.kind.replace(/_/g, ' ') + ', $' + money(entry.amountCents) + ', ' + (entry.description || '') + ', ' + new Date(entry.createdAt).toUTCString() + ')\n\n' + details });
  res.status(201).json({ message: 'Dispute sent. Reference ' + ref + '. We will reply in My messages.', ticketId: String(ticket._id) });
}
module.exports = { getSettings, saveSettings, checklist, dispute };
