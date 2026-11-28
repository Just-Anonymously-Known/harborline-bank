const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const User = require('../models/User');
const Passkey = require('../models/Passkey');
const { notify } = require('../services/notificationService');
const totp = require('../utils/totp');
const { seal, open } = require('../utils/secretBox');

const WEAK_PINS = new Set(['0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '1234', '4321', '2580', '0123']);
const sha = text => crypto.createHash('sha256').update(String(text).replace(/[\s-]/g, '').toLowerCase()).digest('hex');

async function passwordOk(userId, password) {
  const user = await User.findById(userId).select('+passwordHash');
  return !!user && await bcrypt.compare(String(password || ''), user.passwordHash);
}

async function status(req, res) {
  const user = await User.findById(req.session.user.id).select('+backupCodeHashes').lean();
  const keys = await Passkey.find({ userId: req.session.user.id }).sort({ createdAt: 1 }).lean();
  res.json({
    pinSet: !!(await User.exists({ _id: user._id, txPinHash: { $exists: true } })),
    pinSetAt: user.txPinSetAt || null,
    totpEnabled: !!user.totpEnabled,
    backupCodesLeft: (user.backupCodeHashes || []).length,
    passkeys: keys.map(key => ({ id: String(key._id), label: key.label, createdAt: key.createdAt, lastUsedAt: key.lastUsedAt || null }))
  });
}

async function setPin(req, res) {
  const pin = String(req.body?.pin || '');
  if (!/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'Your PIN must be exactly 4 digits.' });
  if (WEAK_PINS.has(pin)) return res.status(400).json({ error: 'That PIN is too easy to guess. Choose a different one.' });
  if (!(await passwordOk(req.session.user.id, req.body?.password))) return res.status(403).json({ error: 'Your account password is incorrect.' });
  const user = await User.findById(req.session.user.id).select('+txPinHash');
  const changed = !!user.txPinHash;
  user.txPinHash = await bcrypt.hash(pin, 10); user.txPinSetAt = new Date(); user.txPinFailed = 0; user.txPinLockedUntil = undefined;
  await user.save();
  await notify(user._id, changed ? 'Transaction PIN changed' : 'Transaction PIN created', changed ? 'Your transaction PIN was changed. If this was not you, contact support immediately.' : 'Your transaction PIN is ready. You will use it to approve transfers.');
  res.json({ message: changed ? 'Your transaction PIN was changed.' : 'Your transaction PIN is set.' });
}

async function totpSetup(req, res) {
  if (!(await passwordOk(req.session.user.id, req.body?.password))) return res.status(403).json({ error: 'Your account password is incorrect.' });
  const user = await User.findById(req.session.user.id).select('email totpEnabled');
  if (user.totpEnabled) return res.status(409).json({ error: 'Authenticator app is already on. Turn it off first to set up a new one.' });
  const secret = totp.generateSecret();
  await User.updateOne({ _id: user._id }, { $set: { totpPendingEnc: seal(secret) } });
  res.json({ secret, otpauth: totp.otpauthUrl(secret, user.email) });
}

async function totpEnable(req, res) {
  const user = await User.findById(req.session.user.id).select('+totpPendingEnc +totpLastStep');
  if (!user || !user.totpPendingEnc) return res.status(400).json({ error: 'Start the authenticator setup first.' });
  const step = totp.verifyTotp(open(user.totpPendingEnc), req.body?.code, { lastStep: 0 });
  if (!step) return res.status(400).json({ error: 'That code is not correct. Check the time on your phone and try again.' });
  const codes = Array.from({ length: 8 }, () => { const raw = crypto.randomBytes(5).toString('hex'); return raw.slice(0, 5) + '-' + raw.slice(5); });
  user.totpSecretEnc = user.totpPendingEnc; user.totpPendingEnc = undefined; user.totpEnabled = true; user.totpLastStep = step; user.totpFailed = 0;
  user.backupCodeHashes = codes.map(sha);
  await user.save();
  await notify(user._id, 'Authenticator app turned on', 'Two-step sign-in with your authenticator app is now on.');
  res.json({ message: 'Authenticator app is on.', backupCodes: codes });
}

// Checks an authenticator code or a one-time backup code. Used at sign-in and when turning 2FA off.
async function checkSecondFactor(user, code) {
  if (user.totpLockedUntil && user.totpLockedUntil > new Date()) return { ok: false, locked: true };
  const clean = String(code || '').trim();
  let ok = false;
  const step = totp.verifyTotp(open(user.totpSecretEnc), clean, { lastStep: user.totpLastStep || 0 });
  if (step) { user.totpLastStep = step; ok = true; }
  else if (/^[0-9a-f]{5}-?[0-9a-f]{5}$/i.test(clean)) {
    const hash = sha(clean), idx = (user.backupCodeHashes || []).indexOf(hash);
    if (idx >= 0) { user.backupCodeHashes.splice(idx, 1); ok = true; }
  }
  if (ok) { user.totpFailed = 0; user.totpLockedUntil = undefined; }
  else { user.totpFailed = (user.totpFailed || 0) + 1; if (user.totpFailed >= 5) { user.totpLockedUntil = new Date(Date.now() + 15 * 60 * 1000); user.totpFailed = 0; } }
  await user.save();
  return { ok, locked: false };
}

async function totpDisable(req, res) {
  if (!(await passwordOk(req.session.user.id, req.body?.password))) return res.status(403).json({ error: 'Your account password is incorrect.' });
  const user = await User.findById(req.session.user.id).select('+totpSecretEnc +totpLastStep +totpFailed +totpLockedUntil +backupCodeHashes');
  if (!user.totpEnabled) return res.json({ message: 'Authenticator app is already off.' });
  const result = await checkSecondFactor(user, req.body?.code);
  if (!result.ok) return res.status(result.locked ? 423 : 400).json({ error: result.locked ? 'Too many wrong codes. Try again in 15 minutes.' : 'That code is not correct.' });
  user.totpEnabled = false; user.totpSecretEnc = undefined; user.totpPendingEnc = undefined; user.backupCodeHashes = []; user.totpLastStep = 0;
  await user.save();
  await notify(user._id, 'Authenticator app turned off', 'Two-step sign-in with your authenticator app was turned off. If this was not you, contact support immediately.');
  res.json({ message: 'Authenticator app is off.' });
}

module.exports = { status, setPin, totpSetup, totpEnable, totpDisable, checkSecondFactor, passwordOk };
