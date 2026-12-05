const crypto = require('crypto');
const DeviceSession = require('../models/DeviceSession');
const { sendMail } = require('./emailService');
const { renderEmail } = require('./emailTemplates');
const { appUrl } = require('../utils/origins');
const { makeLockToken } = require('../utils/lockToken');
const { clientIp } = require('../utils/clientIp');

function describeDevice(ua) {
  const text = String(ua || '');
  const os = /iPhone|iPad/.test(text) ? 'iOS' : /Android/.test(text) ? 'Android' : /Windows/.test(text) ? 'Windows' : /Mac OS X|Macintosh/.test(text) ? 'macOS' : /Linux/.test(text) ? 'Linux' : 'Unknown system';
  const browser = /Edg\//.test(text) ? 'Edge' : /OPR\/|Opera/.test(text) ? 'Opera' : /Firefox\//.test(text) ? 'Firefox' : /Chrome\//.test(text) ? 'Chrome' : /Safari\//.test(text) ? 'Safari' : 'Browser';
  return `${browser} on ${os}`;
}

// Email the customer on every sign-in; flag it when the device is new.
async function alertLogin(req, user, label) {
  try {
    if (user.role !== 'customer' || !user.email) return;
    if (String(process.env.LOGIN_ALERTS || '').toLowerCase() === 'off') return;
    if (user.settings && user.settings.signInAlerts === false) return;
    const known = await DeviceSession.countDocuments({ userId: user._id });
    const seenBefore = known ? await DeviceSession.countDocuments({ userId: user._id, label }) : 1;
    const isNew = Boolean(known) && !seenBefore;
    const when = new Date().toUTCString();
    const ip = typeof clientIp === 'function' ? clientIp(req) : '';
    const device = describeDevice(label);
    const subject = isNew ? 'New device sign-in to your Harborline account' : 'New sign-in to your Harborline account';
    const intro = isNew
      ? 'Your account was just accessed from a device we have not seen before. If this was you, no action is needed. If not, reset your password right away and contact support.'
      : 'Your Harborline account was just signed in to. If this was you, no action is needed. If it was not, reset your password right away and contact support.';
    sendMail({
      to: user.email,
      subject,
      text: `${intro}\n\nWhen: ${when}\nDevice: ${device}\n${ip ? 'IP address: ' + ip + '\n' : ''}`,
      html: renderEmail({ title: isNew ? 'New device sign-in' : 'You just signed in', intro, rows: [['When', when], ['Device', device], ['IP address', ip], ['New device', isNew ? 'Yes' : 'No']], ctaLabel: appUrl() ? 'This wasn’t me — lock my account' : undefined, ctaUrl: appUrl() ? `${appUrl()}/api/security/lock?t=${encodeURIComponent(makeLockToken(user._id))}` : undefined, note: 'Harborline will never ask for your password, PIN or one-time codes by email.' })
    }).catch(error => console.error('[login alert]', error.message));
  } catch (error) { console.error('[login alert]', error.message); }
}

function sendWelcome(user) {
  try {
    if (user.role !== 'customer' || !user.email) return;
    const first = String(user.name || '').trim().split(/\s+/)[0] || 'there';
    const intro = `Welcome to Harborline, ${first}. Your account is ready. Here is how to get started in a few minutes.`;
    sendMail({
      to: user.email,
      subject: 'Welcome to Harborline',
      text: `${intro}\n\n1. Set your 4-digit transaction PIN in Security.\n2. Turn on biometrics or an authenticator app.\n3. Send, save and pay bills from your dashboard.\n\nThis is a demonstration banking environment. All money shown is simulated.`,
      html: renderEmail({ title: 'Welcome to Harborline', intro, rows: [['Step 1', 'Set your 4-digit transaction PIN'], ['Step 2', 'Turn on biometrics or 2FA'], ['Step 3', 'Send money, pay bills, set goals']], ctaLabel: appUrl() ? 'Open my account' : undefined, ctaUrl: appUrl() || undefined, note: 'Harborline is a demonstration environment. All balances and transactions are simulated.' })
    }).catch(error => console.error('[welcome email]', error.message));
  } catch (error) { console.error('[welcome email]', error.message); }
}

function establishSession(req, user, options = {}) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(async error => {
      if (error) return reject(error);
      req.session.user = { id: String(user._id), role: user.role, adminRole: user.adminRole || 'operations', verified: true };
      req.session.csrf = crypto.randomBytes(32).toString('hex');
      req.session.save(async saveError => {
        if (saveError) return reject(saveError);
        try {
          const label = String(req.get('user-agent') || 'Unknown device').slice(0, 160);
          if (options.welcome) sendWelcome(user);
          else await alertLogin(req, user, label);
          await DeviceSession.create({
            userId: user._id,
            sessionId: req.sessionID,
            label: String(req.get('user-agent') || 'Unknown device').slice(0, 160),
            lastSeenAt: new Date()
          });
          resolve({ csrf: req.session.csrf });
        } catch (deviceError) { reject(deviceError); }
      });
    });
  });
}

module.exports = { establishSession };
