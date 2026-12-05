const crypto = require('crypto');
const User = require('../models/User');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const Beneficiary = require('../models/Beneficiary');
const SavingsGoal = require('../models/SavingsGoal');
const { createAccountNumber } = require('../config/database');

const DAY = 86400000;
const NAMES = ['Amara Nwosu', 'Tunde Bakare', 'Chioma Eze', 'Ibrahim Sule', 'Zainab Yusuf', 'Kelechi Obi', 'Funke Adeyemi', 'Emeka Okafor'];
const ITEMS = [['Food & drink', ['Chicken Republic', 'Shoprite groceries', 'Cafe Neo']], ['Home & bills', ['Electricity token', 'Internet subscription', 'Water bill']], ['Shopping', ['Jumia order', 'Phone accessories']], ['Transport', ['Bolt ride', 'Fuel']], ['Health', ['Pharmacy']]];
const pick = a => a[crypto.randomInt(0, a.length)];

// A throw-away visitor with realistic history, plus a "sample recipient" saved in their address book.
async function createVisitor() {
  const bcrypt = require('bcryptjs');
  const tag = crypto.randomBytes(4).toString('hex');
  const name = pick(NAMES);
  const passwordHash = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 4);
  const user = await User.create({ name, email: `visitor-${tag}@harborline.demo`, passwordHash, role: 'customer', verified: true, isDemo: true, tags: ['visitor'], onboarding: { phone: '+2348000000000', countryOfResidence: 'Nigeria', nationality: 'Nigerian', city: 'Lagos', region: 'Lagos', streetAddress: '12 Marina Road', postalCode: '101001', addressCountry: 'Nigeria', employmentStatus: 'Employed', sourceOfFunds: 'Salary', monthlyDeposits: '$1,000 – $5,000', accountPurpose: 'Everyday banking', taxResidence: 'Nigeria', termsAcceptedAt: new Date() } });
  const checking = await Account.create({ userId: user._id, accountNumber: await createAccountNumber(), accountType: 'checking', nickname: 'Everyday Checking' });
  const savings = await Account.create({ userId: user._id, accountNumber: await createAccountNumber(), accountType: 'savings', nickname: 'Rainy Day' });
  const friend = await User.create({ name: 'Sample Recipient', email: `friend-${tag}@harborline.demo`, passwordHash, role: 'customer', verified: true, isDemo: true, tags: ['visitor-friend'] });
  const friendAcct = await Account.create({ userId: friend._id, accountNumber: await createAccountNumber(), accountType: 'checking', nickname: 'Everyday Checking' });
  await Beneficiary.create({ userId: user._id, accountNumber: friendAcct.accountNumber, name: friend.name, nickname: 'Sample friend', favorite: true });
  const entries = []; let run = 0;
  const add = (daysAgo, kind, amountCents, description, category, counterpartyName) => entries.push({ transferGroup: crypto.randomUUID(), accountId: checking._id, kind, amountCents, description, category, counterpartyName, createdAt: new Date(Date.now() - daysAgo * DAY - crypto.randomInt(0, 40000) * 1000) });
  for (let m = 2; m >= 0; m--) {
    add(m * 30 + 26, 'funding', crypto.randomInt(300000, 450000), 'Salary credit', 'Transfer', 'Employer Ltd');
    for (let i = 0; i < 7; i++) { const [cat, names] = pick(ITEMS); add(m * 30 + crypto.randomInt(1, 25), 'card_purchase', crypto.randomInt(800, 30000), pick(names), cat, ''); }
    add(m * 30 + 12, 'transfer_out', crypto.randomInt(10000, 60000), 'Sent to family', 'Transfer', 'Ngozi Eze');
  }
  entries.sort((a, b) => a.createdAt - b.createdAt);
  for (const e of entries) { run += (e.kind === 'funding' ? e.amountCents : -e.amountCents); if (run < 0) { run += e.amountCents; e.skip = true; continue; } e.balanceAfterCents = run; }
  await LedgerEntry.insertMany(entries.filter(e => !e.skip));
  checking.balanceCents = run; await checking.save();
  savings.balanceCents = 150000; await savings.save();
  await LedgerEntry.create({ transferGroup: crypto.randomUUID(), accountId: savings._id, kind: 'funding', amountCents: 150000, balanceAfterCents: 150000, description: 'Opening deposit', category: 'Transfer', counterpartyName: 'Harborline' });
  try { await SavingsGoal.create({ userId: user._id, accountId: savings._id, name: 'New laptop', targetCents: 400000, savedCents: 150000 }); } catch (e) { /* goal model shape may differ; not essential */ }
  return user;
}

// Visitors disappear after 24 hours; this keeps the database tidy on the free plan.
async function purgeOldVisitors() {
  const cutoff = new Date(Date.now() - DAY);
  const users = await User.find({ isDemo: true, tags: { $in: ['visitor', 'visitor-friend'] }, createdAt: { $lt: cutoff } }).select('_id').lean();
  if (!users.length) return 0;
  const ids = users.map(u => u._id);
  const accountIds = await Account.find({ userId: { $in: ids } }).distinct('_id');
  await LedgerEntry.deleteMany({ accountId: { $in: accountIds } });
  for (const name of ['Notification', 'DeviceSession', 'Passkey', 'Beneficiary', 'Card', 'SavingsGoal', 'ScheduledTransfer', 'Budget', 'SupportTicket']) { try { await require('../models/' + name).deleteMany({ userId: { $in: ids } }); } catch (e) { /* ignore */ } }
  await Account.deleteMany({ userId: { $in: ids } });
  await User.deleteMany({ _id: { $in: ids } });
  return ids.length;
}
module.exports = { createVisitor, purgeOldVisitors };
