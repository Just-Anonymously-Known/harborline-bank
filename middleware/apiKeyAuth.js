const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const ApiKey = require('../models/ApiKey');
const hashKey = k => crypto.createHash('sha256').update(String(k)).digest('hex');

async function requireApiKey(req, res, next) {
  const m = /^Bearer (hbk_[a-f0-9]{32,64})$/.exec(req.get('authorization') || '');
  if (!m) return res.status(401).json({ error: 'Send your key as: Authorization: Bearer hbk_...' });
  const key = await ApiKey.findOne({ hash: hashKey(m[1]), revokedAt: null }).select('userId lastUsedAt').lean();
  if (!key) return res.status(401).json({ error: 'That API key is not valid or was revoked.' });
  req.apiUserId = String(key.userId); req.apiKeyId = String(key._id);
  if (!key.lastUsedAt || Date.now() - new Date(key.lastUsedAt).getTime() > 60000) ApiKey.updateOne({ _id: key._id }, { lastUsedAt: new Date() }).catch(() => {});
  next();
}
const apiKeyLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, keyGenerator: req => String(req.get('authorization') || '').slice(0, 80) || req.ip, validate: false, message: { error: 'Too many requests. Limit is 60 a minute.' } });
module.exports = { requireApiKey, apiKeyLimiter, hashKey };
