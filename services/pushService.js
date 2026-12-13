// Real push notifications (arrive even when the app is closed). Needs the web-push package and VAPID keys;
// without them everything here quietly does nothing and the app keeps working.
const PushSubscription = require('../models/PushSubscription');

let wp = null, ready = false;
function init() {
  if (ready) return !!wp;
  ready = true;
  const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return false;
  try { wp = require('web-push'); wp.setVapidDetails(process.env.VAPID_SUBJECT || ('mailto:' + (process.env.SUPPORT_EMAIL || 'support@example.com')), pub, priv); }
  catch (e) { wp = null; console.error('push disabled:', e.message); }
  return !!wp;
}
const enabled = () => init();
const publicKey = () => process.env.VAPID_PUBLIC_KEY || '';

async function sendPush(userId, title, body) {
  if (!init()) return;
  const subs = await PushSubscription.find({ userId }).limit(10).lean();
  const payload = JSON.stringify({ title: String(title).slice(0, 80), body: String(body).slice(0, 200) });
  await Promise.all(subs.map(async s => {
    try { await wp.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 3600 }); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await PushSubscription.deleteOne({ _id: s._id }); }
  }));
}

async function config(req, res) { res.json({ enabled: enabled(), publicKey: enabled() ? publicKey() : '' }); }
async function subscribe(req, res) {
  const sub = req.body.subscription || {};
  if (!enabled()) return res.status(400).json({ error: 'Push notifications are not set up on this server yet.' });
  if (!/^https:\/\//.test(String(sub.endpoint || '')) || !sub.keys?.p256dh || !sub.keys?.auth) return res.status(400).json({ error: 'That device did not send a valid subscription.' });
  await PushSubscription.findOneAndUpdate({ endpoint: String(sub.endpoint) }, { userId: req.session.user.id, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) }, userAgent: String(req.get('user-agent') || '').slice(0, 200) }, { upsert: true });
  res.json({ message: 'This device will now get alerts even when Harborline is closed.' });
}
async function unsubscribe(req, res) {
  await PushSubscription.deleteOne({ endpoint: String(req.body.endpoint || ''), userId: req.session.user.id });
  res.json({ message: 'Alerts turned off for this device.' });
}
module.exports = { sendPush, enabled, config, subscribe, unsubscribe };
