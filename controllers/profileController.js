const crypto = require('crypto');
const User = require('../models/User');
const Account = require('../models/Account');
const { hashOtp } = require('../utils/identity');
const { sendMail } = require('../services/emailService');
const { renderEmail } = require('../services/emailTemplates');
const { notify } = require('../services/notificationService');

const TEXT = { streetAddress: 160, city: 80, region: 80, postalCode: 20, addressCountry: 80, countryOfResidence: 80, taxResidence: 80, employmentStatus: 40, sourceOfFunds: 60, monthlyDeposits: 60, accountPurpose: 60 };
const EDITABLE = ['email', 'phone', ...Object.keys(TEXT)];
const mailConfigured = () => Boolean(process.env.SMTP_HOST || process.env.BREVO_API_KEY);

function view(user) {
  const o = user.onboarding || {};
  return {
    name: user.name, email: user.email, phone: o.phone || '', dateOfBirth: o.dateOfBirth || null, nationality: o.nationality || '',
    countryOfResidence: o.countryOfResidence || '', streetAddress: o.streetAddress || '', city: o.city || '', region: o.region || '',
    postalCode: o.postalCode || '', addressCountry: o.addressCountry || '', employmentStatus: o.employmentStatus || '',
    sourceOfFunds: o.sourceOfFunds || '', monthlyDeposits: o.monthlyDeposits || '', accountPurpose: o.accountPurpose || '',
    taxResidence: o.taxResidence || '', termsAcceptedAt: o.termsAcceptedAt || null, memberSince: user.createdAt,
    security: { pinSet: Boolean(user.txPinSetAt), totp: Boolean(user.totpEnabled) }
  };
}

async function getProfile(req, res) {
  const user = await User.findById(req.session.user.id);
  if (!user) return res.status(404).json({ error: 'Profile not found.' });
  const accounts = await Account.find({ userId: user._id }).sort({ accountType: 1 }).lean();
  res.json({ profile: view(user), accounts: accounts.map(a => ({ accountNumber: a.accountNumber, accountType: a.accountType, nickname: a.nickname || '' })) });
}

function validate(changes, user) {
  const clean = {};
  for (const [k, raw] of Object.entries(changes || {})) {
    if (!EDITABLE.includes(k)) throw Object.assign(new Error('You cannot change "' + k + '" here. Contact support to change your name, date of birth or nationality.'), { status: 400 });
    const v = String(raw ?? '').trim();
    if (k === 'email') {
      const e = v.toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) || e.length > 254) throw Object.assign(new Error('Enter a valid email address.'), { status: 400 });
      if (e !== user.email) clean.email = e;
    } else if (k === 'phone') {
      const p = v.replace(/[\s-]/g, '');
      if (!/^\+\d{6,15}$/.test(p)) throw Object.assign(new Error('Enter your phone number with country code, like +2348012345678.'), { status: 400 });
      if (p !== (user.onboarding?.phone || '')) clean.phone = p;
    } else {
      if (v.length > TEXT[k]) throw Object.assign(new Error('That value is too long.'), { status: 400 });
      if (['streetAddress', 'city', 'countryOfResidence', 'addressCountry'].includes(k) && !v) throw Object.assign(new Error('This field cannot be empty.'), { status: 400 });
      if (v !== (user.onboarding?.[k] || '')) clean[k] = v;
    }
  }
  return clean;
}

async function requestChange(req, res) {
  const user = await User.findById(req.session.user.id).select('+pendingChangeSentAt');
  if (!user) return res.status(404).json({ error: 'Profile not found.' });
  if (user.isDemo) return res.status(400).json({ error: 'Profile changes are turned off in the demo.' });
  const changes = validate(req.body?.changes, user);
  if (!Object.keys(changes).length) return res.status(400).json({ error: 'You have not changed anything.' });
  if (changes.email && await User.exists({ email: changes.email, _id: { $ne: user._id } })) return res.status(409).json({ error: 'That email address is already used by another account.' });
  if (user.pendingChangeSentAt && Date.now() - user.pendingChangeSentAt.getTime() < 30000) return res.status(429).json({ error: 'Please wait a few seconds before asking for another code.' });
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  user.pendingChange = changes;
  user.pendingChangeHash = hashOtp(code);
  user.pendingChangeExpires = new Date(Date.now() + 10 * 60 * 1000);
  user.pendingChangeAttempts = 0;
  user.pendingChangeSentAt = new Date();
  user.markModified('pendingChange');
  await user.save();
  const to = changes.email || user.email;
  const labels = Object.keys(changes).map(k => k === 'email' ? 'Email address' : k === 'phone' ? 'Phone number' : k.replace(/([A-Z])/g, ' $1').toLowerCase());
  try {
    await sendMail({ to, subject: 'Harborline: confirm your profile change', text: 'Your confirmation code is ' + code + '. It expires in 10 minutes. You asked to change: ' + labels.join(', ') + '. If this was not you, do not share the code and contact support.',
      html: renderEmail({ title: 'Confirm your profile change', intro: 'Use this code to confirm: ' + labels.join(', ') + '.', code, note: 'It expires in 10 minutes. If this was not you, ignore this email and contact support.' }) });
  } catch (e) { console.error('profile code email failed:', e.message); if (mailConfigured()) return res.status(502).json({ error: 'We could not send the code right now. Please try again.' }); }
  res.json({ message: 'We sent a 6-digit code to ' + to + '.', ...(mailConfigured() ? {} : { devOtp: code }) });
}

async function verifyChange(req, res) {
  const user = await User.findById(req.session.user.id).select('+pendingChange +pendingChangeHash +pendingChangeExpires +pendingChangeAttempts');
  const code = String(req.body?.code || '').trim();
  if (!user || !user.pendingChangeHash || !user.pendingChange || !user.pendingChangeExpires) return res.status(400).json({ error: 'No change is waiting. Start again.' });
  if (user.pendingChangeExpires <= new Date()) return res.status(400).json({ error: 'That code has expired. Request a new one.' });
  if (user.pendingChangeAttempts >= 5) return res.status(429).json({ error: 'Too many wrong codes. Request a new one.' });
  const a = Buffer.from(hashOtp(code)), b = Buffer.from(user.pendingChangeHash);
  if (!/^\d{6}$/.test(code) || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    user.pendingChangeAttempts += 1; await user.save();
    return res.status(400).json({ error: 'That code is not correct.' });
  }
  const changes = user.pendingChange, oldEmail = user.email;
  if (changes.email && await User.exists({ email: changes.email, _id: { $ne: user._id } })) return res.status(409).json({ error: 'That email address is already used by another account.' });
  user.onboarding = user.onboarding || {};
  for (const [k, v] of Object.entries(changes)) { if (k === 'email') user.email = v; else user.onboarding[k] = v; }
  user.markModified('onboarding');
  user.pendingChange = undefined; user.pendingChangeHash = undefined; user.pendingChangeExpires = undefined; user.pendingChangeAttempts = 0;
  await user.save();
  if (req.session.user) req.session.user.email = user.email;
  const labels = Object.keys(changes).map(k => k === 'email' ? 'email address' : k === 'phone' ? 'phone number' : 'profile details');
  await notify(user._id, 'Profile updated', 'Your ' + [...new Set(labels)].join(' and ') + ' was changed.');
  const notice = to => sendMail({ to, subject: 'Harborline: your profile was changed', text: 'Your ' + [...new Set(labels)].join(' and ') + ' was changed. If this was not you, contact Harborline support immediately.', html: renderEmail({ title: 'Your profile was changed', intro: 'Your ' + [...new Set(labels)].join(' and ') + ' was updated.', note: 'If this was not you, contact Harborline support immediately.' }) }).catch(e => console.error('profile notice failed:', e.message));
  notice(user.email); if (changes.email) notice(oldEmail);
  res.json({ message: 'Your details were updated.', email: user.email });
}
module.exports = { getProfile, requestChange, verifyChange };
