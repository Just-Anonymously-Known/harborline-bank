const crypto = require('crypto');
const DeviceSession = require('../models/DeviceSession');
const { sendMail } = require('./emailService');
const { renderEmail } = require('./emailTemplates');
const { appUrl } = require('../utils/origins');
const { clientIp } = require('../utils/clientIp');

// Email the customer when a sign-in comes from a device they have not used before.
async function alertNewDevice(req, user, label) {
  try {
    if (user.role !== 'customer' || !user.email) return;
    const known = await DeviceSession.countDocuments({ userId: user._id });
    if (!known) return;
    const seenBefore = await DeviceSession.countDocuments({ userId: user._id, label });
    if (seenBefore) return;
    const when = new Date().toUTCString();
    const ip = typeof clientIp === 'function' ? clientIp(req) : '';
    sendMail({
      to: user.email,
      subject: 'New sign-in to your Harborline account',
      text: `We noticed a sign-in from a new device on ${when}.\nDevice: ${label}\n${ip ? 'IP address: ' + ip + '\n' : ''}If this was you, no action is needed. If not, reset your password right away.`,
      html: renderEmail({ title: 'New sign-in to your account', intro: 'We noticed a sign-in from a device we have not seen before. If this was you, no action is needed. If it was not, reset your password right away.', rows: [['When', when], ['Device', label], ['IP address', ip]], ctaLabel: appUrl() ? 'Review signed-in devices' : undefined, ctaUrl: appUrl() || undefined })
    }).catch(error => console.error('[new-device alert]', error.message));
  } catch (error) { console.error('[new-device alert]', error.message); }
}


function establishSession(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(async error => {
      if (error) return reject(error);
      req.session.user = { id: String(user._id), role: user.role, adminRole: user.adminRole || 'operations', verified: true };
      req.session.csrf = crypto.randomBytes(32).toString('hex');
      req.session.save(async saveError => {
        if (saveError) return reject(saveError);
        try {
          const label = String(req.get('user-agent') || 'Unknown device').slice(0, 160);
          await alertNewDevice(req, user, label);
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
