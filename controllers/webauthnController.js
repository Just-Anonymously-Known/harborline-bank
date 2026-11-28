const User = require('../models/User');
const Passkey = require('../models/Passkey');
const { notify } = require('../services/notificationService');
const { isAllowedOrigin, appUrl } = require('../utils/origins');
const w = require('../utils/webauthn');
const { passwordOk } = require('./securityController');

function rpIdFor(req) {
  const origin = req.get('origin');
  const base = origin && isAllowedOrigin(origin) ? origin : appUrl();
  try { return new URL(base).hostname; } catch { return 'localhost'; }
}
const fresh = (req, type) => { const c = req.session.webauthn; return c && c.type === type && c.exp > Date.now() ? c.challenge : null; };
const store = (req, type) => { const challenge = w.newChallenge(); req.session.webauthn = { type, challenge, exp: Date.now() + 5 * 60 * 1000 }; return challenge; };

async function registerOptions(req, res) {
  if (!(await passwordOk(req.session.user.id, req.body?.password))) return res.status(403).json({ error: 'Your account password is incorrect.' });
  const user = await User.findById(req.session.user.id).select('email name').lean();
  const existing = await Passkey.find({ userId: user._id }).select('credentialId').lean();
  if (existing.length >= 5) return res.status(400).json({ error: 'You can register up to 5 devices. Remove one first.' });
  res.json({ publicKey: {
    challenge: store(req, 'register'), rp: { name: 'Harborline', id: rpIdFor(req) },
    user: { id: w.b64u(Buffer.from(String(user._id))), name: user.email, displayName: user.name },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
    excludeCredentials: existing.map(key => ({ type: 'public-key', id: key.credentialId })), timeout: 60000, attestation: 'none'
  } });
}

async function registerVerify(req, res) {
  const challenge = fresh(req, 'register');
  try {
    const out = w.verifyRegistration({ response: req.body?.response || {}, challenge, rpId: rpIdFor(req), isAllowedOrigin });
    delete req.session.webauthn;
    await Passkey.create({ userId: req.session.user.id, credentialId: out.credentialId, publicKeyPem: out.publicKeyPem, alg: out.alg, counter: out.counter, label: String(req.body?.label || 'This device').slice(0, 60) });
    await notify(req.session.user.id, 'Biometrics turned on', 'Fingerprint or face approval was added for transfers on a device.');
    res.json({ message: 'Biometrics are on for this device.' });
  } catch (error) { res.status(400).json({ error: error.message }); }
}

async function authOptions(req, res) {
  const keys = await Passkey.find({ userId: req.session.user.id }).select('credentialId').lean();
  if (!keys.length) return res.status(404).json({ error: 'Biometrics are not set up yet.' });
  res.json({ publicKey: { challenge: store(req, 'auth'), rpId: rpIdFor(req), allowCredentials: keys.map(key => ({ type: 'public-key', id: key.credentialId })), userVerification: 'required', timeout: 60000 } });
}

async function authVerify(req, res) {
  const challenge = fresh(req, 'auth');
  try {
    const key = await Passkey.findOne({ userId: req.session.user.id, credentialId: String(req.body?.response?.id || '') });
    if (!key) throw new Error('This device is not registered for biometrics.');
    key.counter = w.verifyAssertion({ response: req.body.response, challenge, rpId: rpIdFor(req), isAllowedOrigin, publicKeyPem: key.publicKeyPem, storedCounter: key.counter });
    key.lastUsedAt = new Date(); await key.save();
    delete req.session.webauthn;
    req.session.txAuth = { until: Date.now() + 2 * 60 * 1000 };
    res.json({ ok: true });
  } catch (error) { res.status(400).json({ error: error.message }); }
}

async function remove(req, res) {
  if (!(await passwordOk(req.session.user.id, req.body?.password))) return res.status(403).json({ error: 'Your account password is incorrect.' });
  await Passkey.deleteOne({ _id: req.params.id, userId: req.session.user.id });
  res.json({ message: 'Device removed.' });
}

module.exports = { registerOptions, registerVerify, authOptions, authVerify, remove };
