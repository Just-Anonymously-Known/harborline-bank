const User = require('../models/User');
const SupportTicket = require('../models/SupportTicket');
const { notify } = require('../services/notificationService');
const { sendMail } = require('../services/emailService');
const { renderEmail } = require('../services/emailTemplates');
const { recordAdminAction } = require('../services/auditService');
const mongoose = require('mongoose');

const clean = (v, n) => String(v || '').trim().slice(0, n);
const norm = v => String(v || '').toLowerCase().replace(/[^a-z]/g, '');

async function request(req, res) {
  const email = clean(req.body.email, 254).toLowerCase();
  const fullName = clean(req.body.fullName, 80), dob = clean(req.body.dob, 10), phoneLast4 = clean(req.body.phoneLast4, 4), message = clean(req.body.message, 2000);
  if (!/^\S+@\S+\.\S+$/.test(email) || fullName.length < 3 || message.length < 10) return res.status(400).json({ error: 'Enter the account email, your full name and a short explanation.' });
  const user = await User.findOne({ email }).select('name onboarding').lean();
  const identity = { accountFound: Boolean(user), nameMatch: Boolean(user && norm(user.name) === norm(fullName)), dobMatch: Boolean(user && user.onboarding?.dateOfBirth && dob && new Date(user.onboarding.dateOfBirth).toISOString().slice(0, 10) === dob), phoneMatch: Boolean(user && phoneLast4 && String(user.onboarding?.phone || '').replace(/\D/g, '').endsWith(phoneLast4.replace(/\D/g, '')) && phoneLast4.length === 4) };
  await SupportTicket.create({ userId: user ? user._id : null, email, name: fullName, subject: 'Account recovery request', category: 'Account access', priority: 'high', message: message + '\n\n(Identity answers are checked automatically and shown to support.)', identity });
  res.status(201).json({ message: 'Request received. Our team will check your details and contact you by email.' });
}
async function changeEmail(req, res) {
  const user = await User.findOne({ _id: String(req.params.id), role: 'customer' });
  if (!user) return res.status(404).json({ error: 'Customer not found.' });
  const next = clean(req.body.newEmail, 254).toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(next)) return res.status(400).json({ error: 'Enter a valid new email.' });
  if (await User.exists({ email: next, _id: { $ne: user._id } })) return res.status(409).json({ error: 'That email is already used.' });
  const old = user.email; user.email = next; await user.save();
  await mongoose.connection.collection('web_sessions').deleteMany({ session: { $regex: String(user._id) } }).catch(() => {});
  await recordAdminAction(req, 'change_customer_email', String(user._id), { from: old, to: next });
  const body = 'The email on your Harborline account was changed after an identity check by our support team. If this was not you, contact support immediately.';
  await notify(user._id, 'Email changed', body);
  for (const to of [old, next]) sendMail({ to, subject: '[Harborline] Your account email was changed', text: body, html: renderEmail({ title: 'Account email changed', intro: body }) }).catch(() => {});
  res.json({ message: 'Email changed. The customer was signed out everywhere and both addresses were notified.' });
}
module.exports = { request, changeEmail };
