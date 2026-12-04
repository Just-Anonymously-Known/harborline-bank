const Setting = require('../models/Setting');
const DEFAULT = { checking: { flat: 0, percent: 0 }, savings: { flat: 0, percent: 0 } };
let cache = null, cachedAt = 0;

function clean(v) {
  const num = x => { const n = Number(x); return Number.isFinite(n) && n >= 0 ? n : 0; };
  const out = {};
  for (const t of ['checking', 'savings']) out[t] = { flat: Math.min(num(v?.[t]?.flat), 1000), percent: Math.min(num(v?.[t]?.percent), 10) };
  return out;
}
async function getFees(force) {
  if (!force && cache && Date.now() - cachedAt < 30000) return cache;
  const row = await Setting.findOne({ key: 'fees' }).lean();
  cache = clean(row?.value || DEFAULT); cachedAt = Date.now();
  return cache;
}
async function saveFees(value) {
  const fees = clean(value);
  await Setting.findOneAndUpdate({ key: 'fees' }, { value: fees }, { upsert: true });
  cache = fees; cachedAt = Date.now();
  return fees;
}
// Fee in cents for an instant transfer of amountCents from an account of the given type.
function feeCents(fees, accountType, amountCents) {
  const f = fees[accountType] || DEFAULT.checking;
  return Math.round(f.flat * 100) + Math.round(amountCents * f.percent / 100);
}
module.exports = { getFees, saveFees, feeCents };
