const crypto = require('crypto');
const Webhook = require('../models/Webhook');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const { money } = require('../utils/finance');
const { resolvesPublic } = require('../utils/urlGuard');

const EVENTS = ['payment.received', 'payment.sent', 'deposit.received', 'invoice.paid', 'test.ping'];
const sign = (secret, t, body) => crypto.createHmac('sha256', secret).update(t + '.' + body).digest('hex');

async function deliver(hook, event, data) {
  const body = JSON.stringify({ id: 'evt_' + crypto.randomBytes(8).toString('hex'), type: event, created: new Date().toISOString(), data });
  const t = Math.floor(Date.now() / 1000), started = Date.now();
  let status = 0, ok = false;
  try {
    const u = new URL(hook.url);
    if (!(await resolvesPublic(u.hostname))) throw new Error('blocked');
    const r = await fetch(hook.url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/json', 'User-Agent': 'Harborline-Webhooks/1', 'Harborline-Signature': 't=' + t + ',v1=' + sign(hook.secret, t, body) }, body });
    status = r.status; ok = r.status >= 200 && r.status < 300;
  } catch { status = 0; }
  const entry = { event, status, ok, ms: Date.now() - started, at: new Date() };
  await Webhook.updateOne({ _id: hook._id }, { $push: { log: { $each: [entry], $slice: -20 } }, $set: ok ? { failures: 0 } : {}, ...(ok ? {} : { $inc: { failures: 1 } }) }).catch(() => {});
  if (!ok) { const h = await Webhook.findById(hook._id).select('failures').lean(); if (h && h.failures >= 15) await Webhook.updateOne({ _id: hook._id }, { active: false }).catch(() => {}); }
  return entry;
}
async function emit(userId, event, data) {
  const hooks = await Webhook.find({ userId, active: true, events: event }).limit(10);
  return Promise.all(hooks.map(h => deliver(h, event, data)));
}
const KIND_EVENT = { transfer_in: 'payment.received', transfer_out: 'payment.sent', funding: 'deposit.received' };
// Called when a ledger row is saved. We wait, then confirm the row really exists (the database transaction committed).
function queue(entry) {
  const event = KIND_EVENT[entry.kind]; if (!event) return;
  setTimeout(async () => {
    try {
      const row = await LedgerEntry.findById(entry._id).lean(); if (!row) return;
      const acct = await Account.findById(row.accountId).select('userId accountNumber').lean(); if (!acct) return;
      if (!(await Webhook.exists({ userId: acct.userId, active: true, events: event }))) return;
      await emit(acct.userId, event, { transaction_id: String(row._id), account: acct.accountNumber, amount: money(row.amountCents), currency: 'USD', description: row.description, counterparty: row.counterpartyName || null, balance_after: money(row.balanceAfterCents) });
    } catch (e) { console.error('webhook queue', e.message); }
  }, 2500).unref();
}
module.exports = { EVENTS, emit, deliver, queue, sign };
