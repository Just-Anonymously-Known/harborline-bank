const crypto = require('crypto');
const mongoose = require('mongoose');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');

const fail = (status, message) => Object.assign(new Error(message), { status });

// Run fn(session) inside a transaction; errors with .status become clean API errors.
async function tx(fn) {
  const session = await mongoose.startSession();
  try { let out; await session.withTransaction(async () => { out = await fn(session); }); return out; }
  finally { await session.endSession(); }
}
async function debit(session, accountId, amount, o = {}) {
  const a = await Account.findById(accountId).session(session);
  if (!a) throw fail(404, 'Account not found.');
  if (a.status !== 'active') throw fail(400, 'This account is frozen or closed.');
  if (a.balanceCents < amount) throw fail(400, o.insufficient || 'Insufficient funds.');
  a.balanceCents -= amount; await a.save({ session });
  const [e] = await LedgerEntry.create([{ transferGroup: o.group || crypto.randomUUID(), accountId: a._id, counterpartyAccountId: o.counterpartyAccountId, counterpartyName: o.counterpartyName, kind: o.kind || 'transfer_out', amountCents: amount, balanceAfterCents: a.balanceCents, description: String(o.description || 'Payment').slice(0, 100), category: o.category || 'Other' }], { session });
  return { account: a, entry: e };
}
async function credit(session, accountId, amount, o = {}) {
  const a = await Account.findById(accountId).session(session);
  if (!a) throw fail(404, 'Account not found.');
  if (a.status !== 'active') throw fail(400, 'The receiving account is frozen or closed.');
  a.balanceCents += amount; await a.save({ session });
  const [e] = await LedgerEntry.create([{ transferGroup: o.group || crypto.randomUUID(), accountId: a._id, counterpartyAccountId: o.counterpartyAccountId, counterpartyName: o.counterpartyName, kind: o.kind || 'transfer_in', amountCents: amount, balanceAfterCents: a.balanceCents, description: String(o.description || 'Payment').slice(0, 100), category: o.category || 'Other' }], { session });
  return { account: a, entry: e };
}
// Money from one account to another, with matching entries on both sides.
async function move(session, fromId, toId, amount, o = {}) {
  const group = crypto.randomUUID();
  const out = await debit(session, fromId, amount, { group, kind: 'transfer_out', counterpartyAccountId: toId, counterpartyName: o.toName, description: o.memo, category: o.category, insufficient: o.insufficient });
  const inn = await credit(session, toId, amount, { group, kind: 'transfer_in', counterpartyAccountId: fromId, counterpartyName: o.fromName, description: o.memo, category: o.category });
  return { out, inn };
}
module.exports = { tx, debit, credit, move, fail };
