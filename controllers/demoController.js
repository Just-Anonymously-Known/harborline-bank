const { createVisitor } = require('../services/demoService');
const { establishSession } = require('../services/sessionService');
const { safeUser } = require('../utils/identity');
const User = require('../models/User');

function enabled() { return String(process.env.DEMO_LOGIN || 'on').toLowerCase() !== 'off'; }
async function status(req, res) { res.json({ enabled: enabled() }); }
async function demoLogin(req, res) {
  if (!enabled()) return res.status(404).json({ error: 'The demo is not available.' });
  if (await User.countDocuments({ isDemo: true, tags: 'visitor' }) >= 300) return res.status(503).json({ error: 'The demo is busy. Please try again in a few minutes.' });
  const user = await createVisitor();
  const info = await establishSession(req, user, { welcome: false });
  res.json({ user: safeUser(user), csrf: info.csrf, demo: true });
}
module.exports = { status, demoLogin, enabled };
