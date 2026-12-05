const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const CardTransaction = require('../models/CardTransaction');
const Card = require('../models/Card');
const { money } = require('../utils/finance');

const IN_KINDS = ['funding', 'transfer_in', 'international_refund', 'loan_disbursement'];
const OUT_KINDS = ['transfer_out', 'card_purchase', 'international_out', 'bill_payment'];
const label = d => d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
const key = d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

// Money in / money out per month and spending by category. Moves between your own accounts and savings goals are excluded.
async function insights(req, res) {
  const months = Math.min(12, Math.max(1, parseInt(req.query.months, 10) || 6));
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
  const accounts = await Account.find({ userId: req.session.user.id }).select('_id').lean();
  const ids = accounts.map(item => item._id), own = new Set(ids.map(String));
  const entries = await LedgerEntry.find({ accountId: { $in: ids }, kind: { $in: [...IN_KINDS, ...OUT_KINDS] }, createdAt: { $gte: start } }).select('kind amountCents category createdAt counterpartyAccountId').limit(10000).lean();
  const cards = await Card.find({ userId: req.session.user.id, cardType: 'credit' }).select('_id').lean();
  const credit = cards.length ? await CardTransaction.find({ userId: req.session.user.id, cardId: { $in: cards.map(item => item._id) }, kind: 'purchase', createdAt: { $gte: start } }).select('amountCents category createdAt').limit(5000).lean() : [];
  const buckets = new Map();
  for (let i = 0; i < months; i++) { const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1)); buckets.set(key(d), { key: key(d), label: label(d), in: 0, out: 0 }); }
  const cats = new Map();
  const add = (date, inCents, outCents, category) => {
    const bucket = buckets.get(key(new Date(date)));
    if (!bucket) return;
    bucket.in += inCents; bucket.out += outCents;
    if (outCents) cats.set(category || 'Other', (cats.get(category || 'Other') || 0) + outCents);
  };
  for (const entry of entries) {
    if (entry.counterpartyAccountId && own.has(String(entry.counterpartyAccountId))) continue;
    if (IN_KINDS.includes(entry.kind)) add(entry.createdAt, entry.amountCents, 0);
    else add(entry.createdAt, 0, entry.amountCents, entry.category);
  }
  for (const item of credit) add(item.createdAt, 0, item.amountCents, item.category);
  const list = [...buckets.values()];
  const totalOut = list.reduce((sum, item) => sum + item.out, 0), totalIn = list.reduce((sum, item) => sum + item.in, 0);
  const categories = [...cats.entries()].sort((a, b) => b[1] - a[1]).map(([name, total]) => ({ name, total: money(total), cents: total, percent: totalOut ? Math.round(total / totalOut * 100) : 0 }));
  const current = list[list.length - 1], previous = list[list.length - 2];
  res.json({
    months: list.map(item => ({ key: item.key, label: item.label, in: money(item.in), out: money(item.out), inCents: item.in, outCents: item.out })),
    categories,
    totals: { in: money(totalIn), out: money(totalOut), net: money(Math.abs(totalIn - totalOut)), netNegative: totalIn < totalOut },
    thisMonth: { in: money(current.in), out: money(current.out) },
    change: previous && previous.out > 0 ? Math.round((current.out - previous.out) / previous.out * 100) : null
  });
}

module.exports = { insights };
