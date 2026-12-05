const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const Account = require('../models/Account');
const LedgerEntry = require('../models/LedgerEntry');
const Budget = require('../models/Budget');
const Beneficiary = require('../models/Beneficiary');
const { cents, money, fmtMoney } = require('../utils/finance');
const { readLockToken } = require('../utils/lockToken');
const { notify } = require('../services/notificationService');
const { escapeHtml } = require('../utils/identity');
const { sendMail } = require('../services/emailService');
const { renderEmail } = require('../services/emailTemplates');
const { appUrl } = require('../utils/origins');

const CATS = ['Food & drink', 'Home & bills', 'Shopping', 'Transport', 'Health', 'Other'];
const SPEND_KINDS = ['transfer_out', 'card_purchase', 'bill_payment', 'international_out'];

async function spentThisMonth(userId) {
  const accounts = await Account.find({ userId }).select('_id').lean();
  const ids = accounts.map(a => a._id), own = new Set(ids.map(String));
  const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
  const entries = ids.length ? await LedgerEntry.find({ accountId: { $in: ids }, kind: { $in: SPEND_KINDS }, createdAt: { $gte: start } }).select('amountCents category counterpartyAccountId').lean() : [];
  const totals = {};
  for (const e of entries) { if (e.counterpartyAccountId && own.has(String(e.counterpartyAccountId))) continue; const c = e.category === 'Transfer' ? 'Other' : (e.category || 'Other'); totals[c] = (totals[c] || 0) + e.amountCents; }
  return totals;
}

async function listBudgets(req, res) {
  const [budgets, spent] = await Promise.all([Budget.find({ userId: req.session.user.id }).lean(), spentThisMonth(req.session.user.id)]);
  const map = new Map(budgets.map(b => [b.category, b]));
  res.json({
    categories: CATS.map(category => {
      const b = map.get(category), s = spent[category] || 0;
      return { category, limit: b ? money(b.limitCents) : null, spent: money(s), percent: b ? Math.min(999, Math.round(s / b.limitCents * 100)) : null, status: !b ? 'none' : s >= b.limitCents ? 'over' : s >= b.limitCents * 0.8 ? 'near' : 'ok' };
    })
  });
}

async function setBudget(req, res) {
  const category = String(req.body.category || '');
  if (!CATS.includes(category)) return res.status(400).json({ error: 'Choose a spending category.' });
  const raw = String(req.body.limit ?? '').trim();
  if (raw === '' || raw === '0') { await Budget.deleteOne({ userId: req.session.user.id, category }); return res.json({ message: 'Budget removed.' }); }
  const limit = cents(raw);
  if (!limit || limit < 100 || limit > 1000000000) return res.status(400).json({ error: 'Enter a monthly budget between $1 and $10,000,000.' });
  await Budget.findOneAndUpdate({ userId: req.session.user.id, category }, { limitCents: limit }, { upsert: true, new: true });
  res.json({ message: 'Budget saved.' });
}

/* ---------- Referral rewards ---------- */
const BONUS_CENTS = Math.max(0, Math.round((Number(process.env.REFERRAL_BONUS) || 10) * 100));
async function ensureCode(user) {
  if (user.referralCode) return user.referralCode;
  for (let i = 0; i < 8; i++) {
    const code = 'HB' + crypto.randomBytes(3).toString('hex').toUpperCase();
    try { user.referralCode = code; await user.save(); return code; } catch (error) { if (error.code !== 11000) throw error; }
  }
  throw new Error('Could not create referral code.');
}
async function referralInfo(req, res) {
  const user = await User.findById(req.session.user.id);
  const code = await ensureCode(user);
  const invited = await User.countDocuments({ referredBy: user._id, referralRewardedAt: { $ne: null } });
  res.json({ code, bonus: money(BONUS_CENTS), invited, earned: money(invited * BONUS_CENTS), canRedeem: !user.referredBy && Date.now() - new Date(user.createdAt).getTime() < 30 * 86400000 });
}
async function creditBonus(userId, label, session) {
  const account = await Account.findOne({ userId, accountType: 'checking', status: 'active' }).session(session);
  if (!account) return false;
  account.balanceCents += BONUS_CENTS; await account.save({ session });
  await LedgerEntry.create([{ transferGroup: crypto.randomUUID(), accountId: account._id, kind: 'funding', amountCents: BONUS_CENTS, balanceAfterCents: account.balanceCents, description: label, category: 'Transfer' }], { session });
  await notify(userId, 'Referral reward', `You received $${fmtMoney(BONUS_CENTS)}. ${label}.`, session);
  return true;
}
async function redeemReferral(req, res) {
  if (!BONUS_CENTS) return res.status(400).json({ error: 'Referral rewards are not active right now.' });
  const code = String(req.body.code || '').trim().toUpperCase();
  const me = await User.findById(req.session.user.id);
  if (me.referredBy) return res.status(400).json({ error: 'You have already used a referral code.' });
  if (Date.now() - new Date(me.createdAt).getTime() > 30 * 86400000) return res.status(400).json({ error: 'Referral codes can only be used in your first 30 days.' });
  const friend = await User.findOne({ referralCode: code, role: 'customer', closedAt: null });
  if (!friend || String(friend._id) === String(me._id)) return res.status(404).json({ error: 'That referral code was not found.' });
  const dbSession = await mongoose.startSession();
  try {
    await dbSession.withTransaction(async () => {
      const fresh = await User.findById(me._id).session(dbSession);
      if (fresh.referredBy) throw Object.assign(new Error('You have already used a referral code.'), { status: 400 });
      fresh.referredBy = friend._id; fresh.referralRewardedAt = new Date(); await fresh.save({ session: dbSession });
      const a = await creditBonus(me._id, 'Welcome referral bonus', dbSession), b = await creditBonus(friend._id, `Referral bonus: ${me.name.split(' ')[0]} joined with your code`, dbSession);
      if (!a || !b) throw Object.assign(new Error('Both accounts need an active checking account to receive the bonus.'), { status: 400 });
    });
  } catch (error) { return res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not apply the code.' }); } finally { dbSession.endSession(); }
  res.json({ message: `Code applied. $${fmtMoney(BONUS_CENTS)} was added to your account.` });
}

/* ---------- Favourite recipients ---------- */
async function updateBeneficiary(req, res) {
  const patch = {};
  if (req.body.nickname !== undefined) patch.nickname = String(req.body.nickname || '').trim().slice(0, 40);
  if (req.body.group !== undefined) patch.group = String(req.body.group || '').trim().slice(0, 30);
  if (req.body.favorite !== undefined) patch.favorite = Boolean(req.body.favorite);
  const item = await Beneficiary.findOneAndUpdate({ _id: req.params.id, userId: req.session.user.id }, { $set: patch }, { new: true });
  if (!item) return res.status(404).json({ error: 'Saved recipient not found.' });
  res.json({ beneficiary: { id: String(item._id), accountNumber: item.accountNumber, name: item.name, nickname: item.nickname, favorite: item.favorite, group: item.group || '' } });
}

/* ---------- "This wasn't me" lock from the sign-in email ---------- */
function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="margin:0;background:#f3f6f8;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#142b40"><div style="max-width:460px;margin:8vh auto;background:#fff;border-radius:14px;padding:28px;border:1px solid #dce5ec"><div style="font-weight:700;font-size:20px;color:#081827;margin-bottom:14px">harborline</div><h1 style="font-size:20px;margin:0 0 10px">${escapeHtml(title)}</h1>${body}</div></body></html>`;
}
async function lockFromEmail(req, res) {
  res.set('Cache-Control', 'no-store').set('Content-Type', 'text/html; charset=utf-8');
  const token = String(req.query.t || '');
  const userId = readLockToken(token);
  if (!userId) return res.status(400).send(page('Link expired', '<p>This security link is invalid or has expired. Sign in and change your password, or contact support.</p>'));
  const user = await User.findOne({ _id: userId, role: 'customer', closedAt: null });
  if (!user) return res.status(404).send(page('Account not found', '<p>We could not find this account.</p>'));
  if (req.query.confirm !== '1') {
    return res.send(page('Lock your account?', `<p>This will freeze your Harborline accounts and sign out every device so nobody can move money. Support can reopen it after verifying you.</p><p><a href="?t=${encodeURIComponent(token)}&confirm=1" style="display:inline-block;background:#b43d3d;color:#fff;padding:12px 18px;border-radius:9px;text-decoration:none;font-weight:600">Yes, lock my account</a></p><p style="color:#66788a;font-size:13px">If this was you signing in, just close this page.</p>`));
  }
  await Account.updateMany({ userId: user._id, status: 'active' }, { status: 'frozen' });
  try { await mongoose.connection.collection('sessions').deleteMany({ session: { $regex: String(user._id) } }); } catch (error) { console.error('lock sessions', error.message); }
  try { await require('../models/DeviceSession').deleteMany({ userId: user._id }); } catch { /* ignore */ }
  await notify(user._id, 'Account locked', 'You locked your account from a security email. Contact support to reopen it.').catch(() => {});
  sendMail({ to: user.email, subject: 'Your Harborline account is locked', text: 'You locked your account from a security email. Contact Harborline support to reopen it.', html: renderEmail({ title: 'Your account is locked', intro: 'You locked your Harborline account from a security email. All devices were signed out and your accounts are frozen. Contact support to reopen it after identity checks.' }) }).catch(() => {});
  res.send(page('Account locked', '<p>Your accounts are frozen and all devices are signed out. Contact Harborline support to reopen it after identity checks.</p>'));
}

module.exports = { listBudgets, setBudget, referralInfo, redeemReferral, updateBeneficiary, lockFromEmail };
