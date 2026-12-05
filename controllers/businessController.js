const Business = require('../models/Business');
const Invoice = require('../models/Invoice');
const PaymentLink = require('../models/PaymentLink');
const Account = require('../models/Account');
const User = require('../models/User');
const LedgerEntry = require('../models/LedgerEntry');
const { cents, money, fmtMoney } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { sendMail } = require('../services/emailService');
const { renderEmail } = require('../services/emailTemplates');
const { appUrl } = require('../utils/origins');
const { createAccountNumber } = require('../config/database');
const ledger = require('../services/ledgerService');
const pay = require('./payController');

const CAN = { owner: ['read', 'invoice', 'payout', 'members', 'fund', 'withdraw'], admin: ['read', 'invoice', 'payout', 'members', 'fund'], accountant: ['read', 'invoice'], viewer: ['read'] };
async function context(req) {
  const me = String(req.session.user.id);
  const b = await Business.findOne({ $or: [{ ownerId: me }, { 'members.userId': me }] });
  if (!b) return null;
  const role = String(b.ownerId) === me ? 'owner' : b.members.find(m => String(m.userId) === me)?.role || 'viewer';
  return { b, role, me };
}
const need = (ctx, perm) => { if (!ctx) throw ledger.fail(404, 'You do not have a business account yet.'); if (!CAN[ctx.role].includes(perm)) throw ledger.fail(403, 'Your role (' + ctx.role + ') cannot do this.'); };
const invView = i => ({ id: String(i._id), number: i.number, description: i.description, amount: money(i.amountCents), status: i.status, customerEmail: i.customerEmail || '', dueDate: i.dueDate, slug: i.slug, createdAt: i.createdAt, paidAt: i.paidAt });

async function overview(req, res) {
  const ctx = await context(req);
  if (!ctx) return res.json({ business: null });
  const { b, role } = ctx;
  const [acct, invoices, entries] = await Promise.all([Account.findById(b.accountId).lean(), Invoice.find({ businessId: b._id }).sort({ createdAt: -1 }).limit(40).lean(), LedgerEntry.find({ accountId: b.accountId }).sort({ createdAt: -1 }).limit(25).lean()]);
  res.json({ business: { id: String(b._id), name: b.name, regNumber: b.regNumber, accountNumber: acct.accountNumber, balance: money(acct.balanceCents), status: acct.status }, role, can: CAN[role], members: b.members.map(m => ({ userId: String(m.userId), email: m.email, name: m.name, role: m.role })), invoices: invoices.map(invView), transactions: entries.map(e => ({ id: String(e._id), kind: e.kind, amount: money(e.amountCents), description: e.description, who: e.counterpartyName || '', at: e.createdAt, credit: ['transfer_in', 'funding', 'loan_disbursement', 'voucher_redeem', 'deposit_return', 'fx_convert_in'].includes(e.kind) })) });
}
async function create(req, res) {
  const me = req.session.user.id;
  const name = String(req.body.name || '').trim().slice(0, 80), reg = String(req.body.regNumber || '').trim().slice(0, 40);
  if (name.length < 2) return res.status(400).json({ error: 'Enter your business name.' });
  if (await Business.exists({ ownerId: me })) return res.status(400).json({ error: 'You already have a business account.' });
  const acct = await Account.create({ userId: me, accountNumber: await createAccountNumber(), accountType: 'business', nickname: name.slice(0, 40) });
  await Business.create({ ownerId: me, name, regNumber: reg, accountId: acct._id });
  res.status(201).json({ message: 'Business account opened.' });
}
async function setMember(req, res) {
  const ctx = await context(req); need(ctx, 'members');
  const email = String(req.body.email || '').trim().toLowerCase(), role = ['admin', 'accountant', 'viewer'].includes(req.body.role) ? req.body.role : 'viewer';
  const u = await User.findOne({ email, role: 'customer', verified: true }).select('name email').lean();
  if (!u) return res.status(404).json({ error: 'No Harborline customer uses that email.' });
  if (String(u._id) === String(ctx.b.ownerId)) return res.status(400).json({ error: 'The owner already has full access.' });
  if (await Business.exists({ _id: { $ne: ctx.b._id }, $or: [{ ownerId: u._id }, { 'members.userId': u._id }] })) return res.status(400).json({ error: 'That person already belongs to another business.' });
  if (role === 'admin' && ctx.role !== 'owner') return res.status(403).json({ error: 'Only the owner can add administrators.' });
  const ex = ctx.b.members.find(m => String(m.userId) === String(u._id));
  if (ex) { if (ex.role === 'admin' && ctx.role !== 'owner') return res.status(403).json({ error: 'Only the owner can change an administrator.' }); ex.role = role; }
  else { if (ctx.b.members.length >= 20) return res.status(400).json({ error: 'Teams are limited to 20 people.' }); ctx.b.members.push({ userId: u._id, email: u.email, name: u.name, role }); }
  await ctx.b.save();
  await notify(u._id, 'Business team', 'You were added to ' + ctx.b.name + ' as ' + role + '. Open Business to see it.');
  res.json({ message: u.name + ' is now ' + role + '.' });
}
async function removeMember(req, res) {
  const ctx = await context(req); need(ctx, 'members');
  const m = ctx.b.members.find(x => String(x.userId) === String(req.params.userId));
  if (!m) return res.status(404).json({ error: 'Member not found.' });
  if (m.role === 'admin' && ctx.role !== 'owner') return res.status(403).json({ error: 'Only the owner can remove an administrator.' });
  ctx.b.members = ctx.b.members.filter(x => String(x.userId) !== String(req.params.userId)); await ctx.b.save();
  res.json({ message: 'Member removed.' });
}
async function createInvoice(req, res) {
  const ctx = await context(req); need(ctx, 'invoice');
  const amount = cents(req.body.amount), description = String(req.body.description || '').trim().slice(0, 160);
  const email = String(req.body.customerEmail || '').trim().toLowerCase();
  const due = req.body.dueDate ? new Date(req.body.dueDate) : null;
  if (!amount || description.length < 3) return res.status(400).json({ error: 'Enter an amount and a description.' });
  if (email && !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter a valid customer email, or leave it empty.' });
  if (due && Number.isNaN(due.getTime())) return res.status(400).json({ error: 'Enter a valid due date.' });
  const b = await Business.findOneAndUpdate({ _id: ctx.b._id }, { $inc: { invoiceSeq: 1 } }, { new: true });
  const number = 'INV-' + String(b.invoiceSeq).padStart(4, '0');
  const slug = pay.slug();
  await PaymentLink.create({ userId: b.ownerId, accountId: b.accountId, slug, title: b.name + ' · ' + number, amountCents: amount, singleUse: true, invoice: true });
  const inv = await Invoice.create({ businessId: b._id, number, description, amountCents: amount, customerEmail: email || undefined, dueDate: due || undefined, slug, createdBy: ctx.me });
  const link = (appUrl() || '') + '/#/pay/' + slug;
  if (email) sendMail({ to: email, subject: 'Invoice ' + number + ' from ' + b.name, text: b.name + ' sent you invoice ' + number + ' for $' + fmtMoney(amount) + ' (' + description + ').\nPay securely: ' + link, html: renderEmail({ title: 'Invoice ' + number, intro: b.name + ' sent you an invoice for $' + fmtMoney(amount) + ': ' + description, ctaLabel: 'Pay invoice', ctaUrl: link || undefined, note: 'You need a Harborline account to pay.' }) }).catch(e => console.error('invoice mail', e.message));
  res.status(201).json({ message: 'Invoice ' + number + ' created.', invoice: invView(inv), payPath: '/#/pay/' + slug });
}
async function voidInvoice(req, res) {
  const ctx = await context(req); need(ctx, 'invoice');
  const inv = await Invoice.findOneAndUpdate({ _id: String(req.params.id), businessId: ctx.b._id, status: 'unpaid' }, { status: 'void' }, { new: true });
  if (!inv) return res.status(404).json({ error: 'Invoice not found or already paid.' });
  await PaymentLink.updateOne({ slug: inv.slug }, { status: 'disabled' });
  res.json({ message: 'Invoice voided.' });
}
async function fund(req, res) {
  const ctx = await context(req); need(ctx, 'fund');
  const amount = cents(req.body.amount); if (!amount) return res.status(400).json({ error: 'Enter an amount.' });
  const mine = await Account.findOne({ userId: ctx.me, accountType: 'checking' }).select('_id').lean();
  await ledger.tx(s => ledger.move(s, mine._id, ctx.b.accountId, amount, { memo: 'Funding ' + ctx.b.name, toName: ctx.b.name, fromName: 'Personal account', insufficient: 'Insufficient funds in your checking account.' }));
  res.json({ message: '$' + fmtMoney(amount) + ' moved into the business account.' });
}
async function withdraw(req, res) {
  const ctx = await context(req); need(ctx, 'withdraw');
  const amount = cents(req.body.amount); if (!amount) return res.status(400).json({ error: 'Enter an amount.' });
  const mine = await Account.findOne({ userId: ctx.me, accountType: 'checking' }).select('_id').lean();
  await ledger.tx(s => ledger.move(s, ctx.b.accountId, mine._id, amount, { memo: 'Owner withdrawal', toName: 'Personal account', fromName: ctx.b.name, insufficient: 'Insufficient business balance.' }));
  res.json({ message: '$' + fmtMoney(amount) + ' moved to your checking account.' });
}
async function payouts(req, res) {
  const ctx = await context(req); need(ctx, 'payout');
  const rows = Array.isArray(req.body.payouts) ? req.body.payouts.slice(0, 50) : [];
  if (!rows.length) return res.status(400).json({ error: 'Add at least one payout.' });
  const results = []; let sent = 0, total = 0;
  for (const row of rows) {
    const number = String(row.accountNumber || '').replace(/\s/g, ''), amount = cents(row.amount), ref = String(row.reference || 'Business payout').trim().slice(0, 80) || 'Business payout';
    if (!/^\d{10}$/.test(number) || !amount) { results.push({ accountNumber: number, ok: false, error: 'Invalid account or amount' }); continue; }
    const to = await Account.findOne({ accountNumber: number, status: 'active' }).lean();
    const owner = to && await User.findOne({ _id: to.userId, role: 'customer', verified: true }).select('name').lean();
    if (!owner || String(to._id) === String(ctx.b.accountId)) { results.push({ accountNumber: number, ok: false, error: 'Account not found' }); continue; }
    try {
      await ledger.tx(s => ledger.move(s, ctx.b.accountId, to._id, amount, { memo: ref, category: 'Other', toName: owner.name, fromName: ctx.b.name, insufficient: 'Insufficient business balance' }));
      sent++; total += amount; results.push({ accountNumber: number, name: owner.name, ok: true, amount: money(amount) });
      await notify(to.userId, 'Payment received', '$' + fmtMoney(amount) + ' from ' + ctx.b.name + ': ' + ref);
    } catch (e) { results.push({ accountNumber: number, ok: false, error: e.status ? e.message : 'Failed' }); if (/Insufficient/.test(e.message)) break; }
  }
  res.json({ message: sent + ' of ' + rows.length + ' payouts sent ($' + fmtMoney(total) + ').', results });
}
module.exports = { overview, create, setMember, removeMember, createInvoice, voidInvoice, fund, withdraw, payouts };
