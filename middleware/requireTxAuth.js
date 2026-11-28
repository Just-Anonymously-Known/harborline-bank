const bcrypt = require('bcryptjs');
const User = require('../models/User');

const MAX_PIN_TRIES = 5;
const LOCK_MS = 15 * 60 * 1000;

// Every action that moves money out must be approved with the transaction PIN
// or with a fresh biometric check (stored in the session for two minutes, used once).
async function requireTxAuth(req, res, next) {
  try {
    const user = await User.findById(req.session.user.id).select('+txPinHash +txPinFailed +txPinLockedUntil');
    if (!user) return res.status(401).json({ error: 'Sign in to continue.' });
    if (!user.txPinHash) return res.status(428).json({ code: 'PIN_NOT_SET', error: 'Create a transaction PIN before you send money.' });
    const auth = req.session.txAuth;
    if (auth && auth.until > Date.now()) { delete req.session.txAuth; if (req.body) delete req.body.pin; return next(); }
    if (user.txPinLockedUntil && user.txPinLockedUntil > new Date()) {
      const mins = Math.ceil((user.txPinLockedUntil - Date.now()) / 60000);
      return res.status(423).json({ code: 'PIN_LOCKED', error: `Too many wrong PIN attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}, or reset your PIN in Security.` });
    }
    const pin = String(req.body?.pin || '');
    if (!/^\d{4}$/.test(pin)) return res.status(403).json({ code: 'PIN_REQUIRED', error: 'Enter your 4-digit transaction PIN.' });
    if (!(await bcrypt.compare(pin, user.txPinHash))) {
      user.txPinFailed = (user.txPinFailed || 0) + 1;
      const left = MAX_PIN_TRIES - user.txPinFailed;
      if (left <= 0) { user.txPinLockedUntil = new Date(Date.now() + LOCK_MS); user.txPinFailed = 0; }
      await user.save();
      return res.status(403).json({ code: left <= 0 ? 'PIN_LOCKED' : 'PIN_INVALID', error: left <= 0 ? 'Too many wrong PIN attempts. Your PIN is locked for 15 minutes.' : `Incorrect PIN. ${left} attempt${left === 1 ? '' : 's'} left.` });
    }
    if (user.txPinFailed || user.txPinLockedUntil) { user.txPinFailed = 0; user.txPinLockedUntil = undefined; await user.save(); }
    delete req.body.pin;
    next();
  } catch (error) { next(error); }
}

module.exports = { requireTxAuth };
