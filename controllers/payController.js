const crypto = require('crypto');
const PaymentLink = require('../models/PaymentLink');
const Invoice = require('../models/Invoice');
const Voucher = require('../models/Voucher');
const DirectDebit = require('../models/DirectDebit');
const MoneyRequest = require('../models/MoneyRequest');
const Account = require('../models/Account');
const User = require('../models/User');
const { cents, money, fmtMoney } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { sendMail } = require('../services/emailService');
const { renderEmail } = require('../services/emailTemplates');
const { appUrl } = require('../utils/origins');
const ledger = require('../services/ledgerService');

const slug = () => crypto.randomBytes(6).toString('base64url').replace(/[^a-zA-Z0-9]/g, 'x').slice(0, 9).toLowerCase();
const linkView = l => ({ id: String(l._id), slug: l.slug, title: l.title, amount: l.amountCents ? money(l.amountCents) : '', status: l.status, uses: l.uses, received: money(l.receivedCents), singleUse: l.singleUse, createdAt: l.createdAt });

/* ---- payment links ---- */
async function myLinks(req, res) {
  const items = await PaymentLink.find({ userId: req.session.user.id, invoice: { $ne: true } }).sort({ createdAt: -1 }).limit(50).lean();
  res.json({ links: items.map(linkView) });
}
async function createLink(req, res) {
  const uid = req.session.user.id;
  const title = String(req.body.title || '').trim().slice(0, 80);
  const raw = String(req.body.amount ?? '').trim();
  const amount = raw === '' ? 0 : cents(raw);
  if (title.length < 3) return res.status(400).json({ error: 'Give the link a name.' });
  if (amount === null) return res.status(400).json({ error: 'Enter a valid amount, or leave it empty to let people choose.' });
  if (await PaymentLink.countDocuments({ userId: uid, status: 'active' }) >= 30) return res.status(400).json({ error: 'You have too many active links. Disable some first.' });
  const checking = await Account.findOne({ userId: uid, accountType: 'checking', status: 'active' }).select('_id').lean();
  if (!checking) return res.status(400).json({ error: 'You need an active checking account.' });
  const l = await PaymentLink.create({ userId: uid, accountId: checking._id, slug: slug(), title, amountCents: amount, singleUse: Boolean(req.body.singleUse) });
  res.status(201).json({ message: 'Payment link created.', link: linkView(l) });
}
async function setLinkStatus(req, res) {
  const status = req.body.status === 'disabled' ? 'disabled' : 'active';
  const l = await PaymentLink.findOneAndUpdate({ _id: String(req.params.id), userId: req.session.user.id }, { status }, { new: true });
  if (!l) return res.status(404).json({ error: 'Link not found.' });
  res.json({ message: status === 'active' ? 'Link enabled.' : 'Link disabled.', link: linkView(l) });
}
async function linkInfo(req, res) {
  const l = await PaymentLink.findOne({ slug: String(req.params.slug).slice(0, 20) }).lean();
  if (!l || l.status !== 'active') return res.status(404).json({ error: 'This payment link is not available.' });
  const owner = await User.findById(l.userId).select('name').lean();
  res.json({ title: l.title, payee: owner?.name || 'Harborline customer', amount: l.amountCents ? money(l.amountCents) : '', fixed: Boolean(l.amountCents) });
}
// Pays through the normal transfer pipeline so limits, fees, fraud checks, PIN and receipts all apply.
async function payLink(req, res) {
  const l = await PaymentLink.findOne({ slug: String(req.params.slug).slice(0, 20), status: 'active' });
  if (!l) return res.status(404).json({ error: 'This payment link is not available.' });
  const target = await Account.findById(l.accountId).select('accountNumber').lean();
  if (!target) return res.status(404).json({ error: 'This payment link is not available.' });
  const amount = l.amountCents ? money(l.amountCents) : String(req.body.amount || '');
  const paid = cents(amount);
  if (!paid) return res.status(400).json({ error: 'Enter an amount to pay.' });
  const fromAccountId = req.body.fromAccountId;
  req.body = { accountNumber: target.accountNumber, amount, memo: ('Payment: ' + l.title).slice(0, 100), category: 'Other' };
  if (fromAccountId) req.body.fromAccountId = fromAccountId;
  res.on('finish', async () => {
    if (res.statusCode !== 200) return;
    try {
      await PaymentLink.updateOne({ _id: l._id }, { $inc: { uses: 1, receivedCents: paid }, ...(l.singleUse ? { $set: { status: 'disabled' } } : {}) });
      const inv = await Invoice.findOneAndUpdate({ slug: l.slug, status: 'unpaid' }, { status: 'paid', paidAt: new Date() });
      if (inv) require('../services/webhookService').emit(l.userId, 'invoice.paid', { invoice: inv.number, amount: money(paid), link: l.slug }).catch(() => {});
      await notify(l.userId, inv ? 'Invoice paid' : 'Payment link paid', '$' + fmtMoney(paid) + ' received for ' + l.title + '.');
    } catch (e) { console.error('link bookkeeping', e.message); }
  });
  return require('./customerController').transfer(req, res);
}

/* ---- gift vouchers ---- */
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function voucherCode() { let s = ''; for (let i = 0; i < 12; i++) s += ALPHA[crypto.randomInt(0, ALPHA.length)]; return 'HB-' + s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8); }
async function buyVoucher(req, res) {
  const uid = req.session.user.id, amount = cents(req.body.amount);
  const email = String(req.body.recipientEmail || '').trim().toLowerCase();
  const message = String(req.body.message || '').trim().slice(0, 200);
  if (!amount || amount < 500 || amount > 500000) return res.status(400).json({ error: 'Vouchers are from $5 to $5,000.' });
  if (email && !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email, or leave it empty.' });
  if (await Voucher.countDocuments({ issuerId: uid, status: 'active' }) >= 50) return res.status(400).json({ error: 'You have too many unused vouchers.' });
  const checking = await Account.findOne({ userId: uid, accountType: 'checking' }).select('_id').lean();
  const v = await ledger.tx(async s => {
    await ledger.debit(s, checking._id, amount, { kind: 'voucher_purchase', description: 'Gift voucher', counterpartyName: 'Harborline gift voucher', insufficient: 'Insufficient funds for this voucher.' });
    const [x] = await Voucher.create([{ code: voucherCode(), amountCents: amount, issuerId: uid, recipientEmail: email || undefined, message }], { session: s });
    return x;
  });
  if (email) {
    const from = await User.findById(uid).select('name').lean();
    sendMail({ to: email, subject: (from?.name || 'Someone') + ' sent you a Harborline gift voucher', text: 'You received a $' + fmtMoney(amount) + ' gift voucher.\nCode: ' + v.code + '\n' + (message ? message + '\n' : '') + 'Redeem it in the Harborline app under Pay & receive.', html: renderEmail({ title: 'You received a gift voucher', intro: (from?.name || 'Someone') + ' sent you $' + fmtMoney(amount) + '. ' + message, code: v.code, note: 'Redeem it in the Harborline app under Pay & receive.' }) }).catch(e => console.error('voucher mail', e.message));
  }
  res.status(201).json({ message: 'Voucher created. Share the code with the person you want to gift.', voucher: { id: String(v._id), code: v.code, amount: money(v.amountCents) } });
}
async function myVouchers(req, res) {
  const items = await Voucher.find({ issuerId: req.session.user.id }).sort({ createdAt: -1 }).limit(30).lean();
  res.json({ vouchers: items.map(v => ({ id: String(v._id), code: v.status === 'active' ? v.code : v.code.slice(0, 7) + '····', amount: money(v.amountCents), status: v.status, to: v.recipientEmail || '', createdAt: v.createdAt })) });
}
async function redeemVoucher(req, res) {
  const uid = req.session.user.id;
  const code = String(req.body.code || '').toUpperCase().replace(/\s/g, '');
  if (!/^HB-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)) return res.status(400).json({ error: 'That code is not valid. It looks like HB-XXXX-XXXX-XXXX.' });
  const checking = await Account.findOne({ userId: uid, accountType: 'checking' }).select('_id').lean();
  const got = await ledger.tx(async s => {
    const v = await Voucher.findOneAndUpdate({ code, status: 'active' }, { status: 'redeemed', redeemedBy: uid, redeemedAt: new Date() }, { new: true, session: s });
    if (!v) throw ledger.fail(404, 'This voucher is invalid or was already used.');
    await ledger.credit(s, checking._id, v.amountCents, { kind: 'voucher_redeem', description: 'Gift voucher redeemed', counterpartyName: 'Harborline gift voucher' });
    return v;
  });
  await notify(got.issuerId, 'Voucher redeemed', 'Your $' + fmtMoney(got.amountCents) + ' gift voucher was redeemed.');
  res.json({ message: '$' + fmtMoney(got.amountCents) + ' added to your checking account.' });
}

/* ---- split a bill ---- */
async function split(req, res) {
  const me = req.session.user.id;
  const total = cents(req.body.total), reason = String(req.body.reason || '').trim().slice(0, 100);
  const numbers = [...new Set((Array.isArray(req.body.accountNumbers) ? req.body.accountNumbers : []).map(n => String(n).replace(/\s/g, '')))].filter(Boolean);
  const includeMe = req.body.includeMe !== false;
  if (!total || reason.length < 2) return res.status(400).json({ error: 'Enter the total and what it is for.' });
  if (!numbers.length || numbers.length > 10 || numbers.some(n => !/^\d{10}$/.test(n))) return res.status(400).json({ error: 'Add 1 to 10 account numbers (10 digits each).' });
  const accts = await Account.find({ accountNumber: { $in: numbers }, status: 'active' }).lean();
  const users = await User.find({ _id: { $in: accts.map(a => a.userId) }, role: 'customer', verified: true }).select('name').lean();
  const byUser = new Map(users.map(u => [String(u._id), u]));
  const payers = [];
  for (const n of numbers) { const a = accts.find(x => x.accountNumber === n); const u = a && byUser.get(String(a.userId)); if (!u) return res.status(404).json({ error: 'No Harborline account matches ' + n + '.' }); if (String(u._id) === String(me)) return res.status(400).json({ error: 'Do not add your own account; tick "include me" instead.' }); payers.push(u); }
  const people = payers.length + (includeMe ? 1 : 0);
  const share = Math.floor(total / people); let rest = total - share * people;
  if (share < 100) return res.status(400).json({ error: 'Each share must be at least $1.' });
  const requester = await User.findById(me).select('name').lean();
  for (const p of payers) { const amt = share + (rest > 0 ? 1 : 0); if (rest > 0) rest--; await MoneyRequest.create({ requesterId: me, payerId: p._id, amountCents: amt, reason: 'Split: ' + reason }); await notify(p._id, 'Split bill request', (requester?.name || 'A customer') + ' asked for your share of $' + fmtMoney(amt) + ': ' + reason); }
  res.status(201).json({ message: 'Split sent. Each person was asked for about $' + fmtMoney(share) + '.' });
}

/* ---- direct debits ---- */
const FREQ_DAYS = { weekly: 6, monthly: 27 };
const ddView = (d, me) => ({ id: String(d._id), label: d.label, status: d.status, frequency: d.frequency, maxAmount: money(d.maxAmountCents), lastCollectedAt: d.lastCollectedAt, payee: d.payeeName, payer: d.payerName, payeeAccount: '•••• ' + d.payeeAccountNumber.slice(-4), role: String(d.payerId) === String(me) ? 'payer' : 'payee', recent: (d.collections || []).slice(-3).reverse().map(c => ({ amount: money(c.amountCents), at: c.at, ok: c.ok })) });
async function ddList(req, res) {
  const me = req.session.user.id;
  const items = await DirectDebit.find({ $or: [{ payerId: me }, { payeeId: me }] }).sort({ createdAt: -1 }).limit(60).lean();
  res.json({ mandates: items.map(d => ddView(d, me)) });
}
async function ddCreate(req, res) {
  const me = req.session.user.id;
  const number = String(req.body.accountNumber || '').replace(/\s/g, '');
  const max = cents(req.body.maxAmount), label = String(req.body.label || '').trim().slice(0, 60);
  const frequency = req.body.frequency === 'weekly' ? 'weekly' : 'monthly';
  if (!/^\d{10}$/.test(number) || !max || label.length < 2) return res.status(400).json({ error: 'Enter who you are paying (10-digit account), a label and the most they can collect each time.' });
  const acct = await Account.findOne({ accountNumber: number, status: 'active' }).lean();
  const payee = acct && await User.findOne({ _id: acct.userId, role: 'customer', verified: true }).select('name').lean();
  if (!payee) return res.status(404).json({ error: 'No Harborline account matches this number.' });
  if (String(payee._id) === String(me)) return res.status(400).json({ error: 'You cannot set up a direct debit to yourself.' });
  if (await DirectDebit.countDocuments({ payerId: me, status: 'active' }) >= 20) return res.status(400).json({ error: 'You have too many active direct debits.' });
  const payer = await User.findById(me).select('name').lean();
  const d = await DirectDebit.create({ payerId: me, payeeId: payee._id, payeeAccountId: acct._id, payeeAccountNumber: number, payeeName: payee.name, payerName: payer?.name, label, maxAmountCents: max, frequency });
  await notify(payee._id, 'Direct debit set up', (payer?.name || 'A customer') + ' authorised you to collect up to $' + fmtMoney(max) + ' ' + frequency + '.');
  res.status(201).json({ message: 'Direct debit authorised. ' + payee.name + ' can collect up to $' + fmtMoney(max) + ' ' + frequency + '. You can cancel at any time.', mandate: ddView(d, me) });
}
async function ddCancel(req, res) {
  const me = req.session.user.id;
  const d = await DirectDebit.findOneAndUpdate({ _id: String(req.params.id), status: 'active', $or: [{ payerId: me }, { payeeId: me }] }, { status: 'canceled' }, { new: true });
  if (!d) return res.status(404).json({ error: 'Direct debit not found.' });
  await notify(String(d.payerId) === String(me) ? d.payeeId : d.payerId, 'Direct debit canceled', 'The direct debit "' + d.label + '" was canceled.');
  res.json({ message: 'Direct debit canceled.' });
}
async function ddCollect(req, res) {
  const me = req.session.user.id, amount = cents(req.body.amount);
  const d = await DirectDebit.findOne({ _id: String(req.params.id), payeeId: me, status: 'active' });
  if (!d) return res.status(404).json({ error: 'Direct debit not found.' });
  if (!amount) return res.status(400).json({ error: 'Enter an amount.' });
  if (amount > d.maxAmountCents) return res.status(400).json({ error: 'That is above the $' + fmtMoney(d.maxAmountCents) + ' the customer authorised.' });
  if (d.lastCollectedAt && Date.now() - d.lastCollectedAt.getTime() < FREQ_DAYS[d.frequency] * 86400000) return res.status(400).json({ error: 'You already collected for this ' + (d.frequency === 'weekly' ? 'week' : 'month') + '.' });
  const from = await Account.findOne({ userId: d.payerId, accountType: 'checking', status: 'active' }).select('_id').lean();
  try {
    if (!from) throw ledger.fail(400, 'no account');
    await ledger.tx(s => ledger.move(s, from._id, d.payeeAccountId, amount, { memo: 'Direct debit: ' + d.label, category: 'Home & bills', toName: d.payeeName, fromName: d.payerName, insufficient: 'insufficient' }));
  } catch (e) {
    await DirectDebit.updateOne({ _id: d._id }, { $push: { collections: { $each: [{ amountCents: amount, at: new Date(), ok: false }], $slice: -12 } } });
    await notify(d.payerId, 'Direct debit failed', 'We could not collect $' + fmtMoney(amount) + ' for ' + d.label + ' because your balance was too low.');
    return res.status(400).json({ error: 'The customer does not have enough funds right now.' });
  }
  await DirectDebit.updateOne({ _id: d._id }, { $set: { lastCollectedAt: new Date() }, $push: { collections: { $each: [{ amountCents: amount, at: new Date(), ok: true }], $slice: -12 } } });
  await notify(d.payerId, 'Direct debit collected', '$' + fmtMoney(amount) + ' was collected by ' + d.payeeName + ' for ' + d.label + '.');
  res.json({ message: 'Collected $' + fmtMoney(amount) + '.' });
}
module.exports = { myLinks, createLink, setLinkStatus, linkInfo, payLink, buyVoucher, myVouchers, redeemVoucher, split, ddList, ddCreate, ddCancel, ddCollect, slug };
