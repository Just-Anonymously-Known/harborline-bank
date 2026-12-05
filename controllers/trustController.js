const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const DeviceSession = require('../models/DeviceSession');
const LoginAttempt = require('../models/LoginAttempt');
const { notify } = require('../services/notificationService');

const DAYS = 30, NAME = 'hl_td';
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
function cookieToken(req) {
  const m = new RegExp('(?:^|;\\s*)' + NAME + '=([^;]+)').exec(req.headers.cookie || '');
  return m ? decodeURIComponent(m[1]) : '';
}
function parse(req, userId) {
  const raw = cookieToken(req); const i = raw.indexOf('.');
  if (i < 1 || raw.slice(0, i) !== String(userId)) return null;
  return raw.slice(i + 1);
}
// True when this browser holds a trusted-device cookie that is still valid for the user.
async function isTrusted(req, user) {
  const token = parse(req, user._id); if (!token) return false;
  const cutoff = new Date(Date.now() - DAYS * 86400000);
  const r = await User.updateOne({ _id: user._id, trustedDevices: { $elemMatch: { hash: sha(token), createdAt: { $gt: cutoff } } } }, { $set: { 'trustedDevices.$.lastUsedAt': new Date() } });
  return r.matchedCount > 0;
}
async function addTrusted(req, res, user) {
  const token = crypto.randomBytes(32).toString('hex');
  const label = String(req.get('user-agent') || 'Unknown device').slice(0, 160);
  await User.updateOne({ _id: user._id }, { $push: { trustedDevices: { $each: [{ hash: sha(token), label, createdAt: new Date(), lastUsedAt: new Date() }], $slice: -10 } } });
  const prod = process.env.NODE_ENV === 'production';
  res.cookie(NAME, user._id + '.' + token, { httpOnly: true, secure: prod, sameSite: prod ? 'none' : 'lax', maxAge: DAYS * 86400000, path: '/' });
}
async function trustThis(req, res) {
  await addTrusted(req, res, { _id: req.session.user.id });
  await notify(req.session.user.id, 'Trusted device added', 'This device will skip the email code at sign-in for ' + DAYS + ' days.');
  res.json({ message: 'This device is trusted for ' + DAYS + ' days.' });
}
async function listTrusted(req, res) {
  const u = await User.findById(req.session.user.id).select('+trustedDevices').lean();
  const cur = parse(req, req.session.user.id); const curHash = cur ? sha(cur) : '';
  const cutoff = Date.now() - DAYS * 86400000;
  res.json({ days: DAYS, devices: (u.trustedDevices || []).filter(d => new Date(d.createdAt).getTime() > cutoff).map(d => ({ id: String(d._id), label: d.label, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt, current: d.hash === curHash })) });
}
async function removeTrusted(req, res) {
  await User.updateOne({ _id: req.session.user.id }, { $pull: { trustedDevices: { _id: String(req.params.id) } } });
  res.json({ message: 'Device removed. It will need an email code next time.' });
}
async function revokeAll(req, res) {
  const uid = req.session.user.id;
  const others = await DeviceSession.find({ userId: uid, sessionId: { $ne: req.sessionID } }).lean();
  if (others.length) await mongoose.connection.collection('web_sessions').deleteMany({ _id: { $in: others.map(d => d.sessionId) } });
  await DeviceSession.deleteMany({ userId: uid, sessionId: { $ne: req.sessionID } });
  await User.updateOne({ _id: uid }, { $set: { trustedDevices: [] } });
  res.clearCookie(NAME, { path: '/' });
  await notify(uid, 'Signed out everywhere', 'All other devices were signed out and trusted devices were removed.');
  res.json({ message: 'Signed out of ' + others.length + ' other device' + (others.length === 1 ? '' : 's') + '. Trusted devices were removed.' });
}
async function loginHistory(req, res) {
  const u = await User.findById(req.session.user.id).select('email').lean();
  const rows = await LoginAttempt.find({ email: u.email }).sort({ createdAt: -1 }).limit(30).lean();
  res.json({ events: rows.map(r => ({ ok: r.success, at: r.createdAt, ip: r.ip, device: r.userAgent, reason: r.reason })) });
}
module.exports = { isTrusted, addTrusted, trustThis, listTrusted, removeTrusted, revokeAll, loginHistory };
