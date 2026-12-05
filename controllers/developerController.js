const crypto = require('crypto');
const ApiKey = require('../models/ApiKey');
const Webhook = require('../models/Webhook');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const PaymentLink = require('../models/PaymentLink');
const User = require('../models/User');
const { cents, money } = require('../utils/finance');
const { hashKey } = require('../middleware/apiKeyAuth');
const hooks = require('../services/webhookService');
const { checkWebhookUrl } = require('../utils/urlGuard');
const pay = require('./payController');
const { appUrl } = require('../utils/origins');

/* ---- customer screens (signed in) ---- */
async function overview(req, res) {
  const uid = req.session.user.id;
  const [keys, whs] = await Promise.all([ApiKey.find({ userId: uid, revokedAt: null }).sort({ createdAt: -1 }).lean(), Webhook.find({ userId: uid }).sort({ createdAt: -1 }).lean()]);
  res.json({ keys: keys.map(k => ({ id: String(k._id), name: k.name, prefix: k.prefix, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt })), webhooks: whs.map(h => ({ id: String(h._id), url: h.url, events: h.events, active: h.active, failures: h.failures, log: (h.log || []).slice(-5).reverse() })), events: hooks.EVENTS.filter(e => e !== 'test.ping') });
}
async function createKey(req, res) {
  const uid = req.session.user.id, name = String(req.body.name || '').trim().slice(0, 40);
  if (name.length < 2) return res.status(400).json({ error: 'Give the key a name, for example “My shop”.' });
  if (await ApiKey.countDocuments({ userId: uid, revokedAt: null }) >= 5) return res.status(400).json({ error: 'You can have up to 5 active keys. Revoke one first.' });
  const key = 'hbk_' + crypto.randomBytes(24).toString('hex');
  await ApiKey.create({ userId: uid, name, prefix: key.slice(0, 12), hash: hashKey(key) });
  res.status(201).json({ message: 'Key created. Copy it now: it is shown only once.', key });
}
async function revokeKey(req, res) {
  const r = await ApiKey.updateOne({ _id: String(req.params.id), userId: req.session.user.id, revokedAt: null }, { revokedAt: new Date() });
  if (!r.modifiedCount) return res.status(404).json({ error: 'Key not found.' });
  res.json({ message: 'Key revoked. It stops working immediately.' });
}
async function addWebhook(req, res) {
  const uid = req.session.user.id, url = String(req.body.url || '').trim();
  const bad = checkWebhookUrl(url); if (bad) return res.status(400).json({ error: bad });
  const events = (Array.isArray(req.body.events) ? req.body.events : []).filter(e => hooks.EVENTS.includes(e) && e !== 'test.ping');
  if (!events.length) return res.status(400).json({ error: 'Choose at least one event.' });
  if (await Webhook.countDocuments({ userId: uid }) >= 5) return res.status(400).json({ error: 'You can have up to 5 webhooks.' });
  const secret = 'whsec_' + crypto.randomBytes(24).toString('hex');
  const h = await Webhook.create({ userId: uid, url, secret, events });
  res.status(201).json({ message: 'Webhook added. Copy the signing secret now: it is shown only once.', secret, id: String(h._id) });
}
async function removeWebhook(req, res) {
  const r = await Webhook.deleteOne({ _id: String(req.params.id), userId: req.session.user.id });
  if (!r.deletedCount) return res.status(404).json({ error: 'Webhook not found.' });
  res.json({ message: 'Webhook removed.' });
}
async function testWebhook(req, res) {
  const h = await Webhook.findOne({ _id: String(req.params.id), userId: req.session.user.id });
  if (!h) return res.status(404).json({ error: 'Webhook not found.' });
  const r = await hooks.deliver(h, 'test.ping', { hello: 'from Harborline' });
  res.json({ message: r.ok ? 'Your server answered ' + r.status + '.' : 'Your server did not answer with a 2xx (got ' + (r.status || 'no response') + ').', ok: r.ok, status: r.status });
}

/* ---- public API v1 (Bearer key) ---- */
async function accountsFor(uid) { return Account.find({ userId: uid, status: { $in: ['active', 'frozen'] } }).select('accountNumber accountType balanceCents nickname status').lean(); }
async function me(req, res) {
  const [u, accts] = await Promise.all([User.findById(req.apiUserId).select('name').lean(), accountsFor(req.apiUserId)]);
  res.json({ name: u?.name || '', accounts: accts.map(a => ({ account_number: a.accountNumber, type: a.accountType, name: a.nickname || a.accountType, status: a.status, balance: money(a.balanceCents), currency: 'USD' })) });
}
async function transactions(req, res) {
  const accts = await accountsFor(req.apiUserId);
  const number = String(req.query.account || ''), pick = number ? accts.filter(a => a.accountNumber === number) : accts.filter(a => a.accountType === 'checking');
  if (!pick.length) return res.status(404).json({ error: 'Account not found.' });
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const q = { accountId: { $in: pick.map(a => a._id) } };
  if (/^[a-f0-9]{24}$/.test(String(req.query.starting_after || ''))) q._id = { $lt: String(req.query.starting_after) };
  const rows = await LedgerEntry.find(q).sort({ _id: -1 }).limit(limit + 1).lean();
  res.json({ data: rows.slice(0, limit).map(e => ({ id: String(e._id), type: e.kind, amount: money(e.amountCents), currency: 'USD', description: e.description, counterparty: e.counterpartyName || null, balance_after: money(e.balanceAfterCents), created: e.createdAt })), has_more: rows.length > limit });
}
const linkOut = l => ({ id: String(l._id), slug: l.slug, title: l.title, amount: l.amountCents ? money(l.amountCents) : null, status: l.status, payments: l.uses, received: money(l.receivedCents), url: (appUrl() || '') + '/#/pay/' + l.slug });
async function listLinks(req, res) { const rows = await PaymentLink.find({ userId: req.apiUserId, invoice: { $ne: true } }).sort({ createdAt: -1 }).limit(50).lean(); res.json({ data: rows.map(linkOut) }); }
async function getLink(req, res) { const l = await PaymentLink.findOne({ userId: req.apiUserId, slug: String(req.params.slug).slice(0, 20) }).lean(); if (!l) return res.status(404).json({ error: 'Link not found.' }); res.json(linkOut(l)); }
async function createLink(req, res) {
  const title = String(req.body.title || '').trim().slice(0, 80);
  const raw = req.body.amount === undefined || req.body.amount === null ? '' : String(req.body.amount).trim();
  const amount = raw === '' ? 0 : cents(raw);
  if (title.length < 2 || amount === null) return res.status(400).json({ error: 'Send a title and, optionally, a valid amount.' });
  const checking = await Account.findOne({ userId: req.apiUserId, accountType: 'checking' }).select('_id').lean();
  if (!checking) return res.status(400).json({ error: 'No checking account.' });
  if (await PaymentLink.countDocuments({ userId: req.apiUserId }) >= 200) return res.status(400).json({ error: 'Link limit reached.' });
  const l = await PaymentLink.create({ userId: req.apiUserId, accountId: checking._id, slug: pay.slug(), title, amountCents: amount || 0, singleUse: req.body.single_use === true });
  res.status(201).json(linkOut(l));
}
module.exports = { overview, createKey, revokeKey, addWebhook, removeWebhook, testWebhook, me, transactions, listLinks, getLink, createLink };
