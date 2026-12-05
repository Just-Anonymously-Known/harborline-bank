const crypto = require('crypto');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const User = require('../models/User');
const Account = require('../models/Account');
const Card = require('../models/Card');
const DeviceSession = require('../models/DeviceSession');

const { createAccountNumber } = require('../config/database');
const { sendMail } = require('../services/emailService');
const { renderEmail } = require('../services/emailTemplates');
const { establishSession } = require('../services/sessionService');
const { hashOtp, safeUser, isStrongPassword } = require('../utils/identity');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_REGEX = /^\d{6}$/;
const OTP_EXPIRY_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

function logAttempt(req, email, success, reason) {
  try {
    require('../models/LoginAttempt').create({ email: String(email || '').slice(0, 254), ip: require('../utils/clientIp').clientIp(req), success, reason, userAgent: String(req.get('user-agent') || '').slice(0, 200) }).catch(() => {});
  } catch (e) { /* logging must never break sign-in */ }
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function localOtp(code) {
  return process.env.NODE_ENV === 'production'
    ? {}
    : {
        devOtp: process.env.SMTP_HOST || process.env.BREVO_API_KEY ? undefined : code
      };
}

function createOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function setOtp(user, code, purpose) {
  // Keep the last couple of unexpired codes of the same kind valid, so a duplicate request or a slow email still works.
  const stillValid = user.otpPurpose === purpose && user.otpHash && user.otpExpires && user.otpExpires > new Date();
  user.otpPrevHashes = stillValid ? [user.otpHash, ...(user.otpPrevHashes || [])].slice(0, 2) : [];
  user.otpHash = hashOtp(code);
  user.otpExpires = new Date(Date.now() + OTP_EXPIRY_MS);
  user.otpAttempts = 0;
  user.otpPurpose = purpose;
}

function otpProblem(user, code, purpose) {
  if (!user || user.otpPurpose !== purpose || !user.otpHash || !user.otpExpires) return 'none';
  if (user.otpExpires <= new Date()) return 'expired';
  if (user.otpAttempts >= MAX_OTP_ATTEMPTS) return 'locked';
  if (!OTP_REGEX.test(code)) return 'format';
  const submitted = Buffer.from(String(hashOtp(code)));
  const matches = [user.otpHash, ...(user.otpPrevHashes || [])].some(hash => {
    const stored = Buffer.from(String(hash));
    return stored.length === submitted.length && crypto.timingSafeEqual(stored, submitted);
  });
  return matches ? null : 'mismatch';
}

function isValidOtp(user, code, purpose) {
  const problem = otpProblem(user, code, purpose);
  if (problem) console.warn(`[otp] ${purpose} code rejected: ${problem}${user ? ' for ' + user.email : ''}`);
  return !problem;
}

function otpMessage(user, code, purpose, fallback) {
  const problem = otpProblem(user, code, purpose);
  if (problem === 'locked') return 'Too many incorrect attempts. Tap "Send a new code" to get a fresh one.';
  if (problem === 'expired' || problem === 'none') return 'That code has expired or was replaced. Tap "Send a new code" and use the newest email.';
  if (problem === 'format') return 'Enter the 6-digit code exactly as shown in the email.';
  return fallback;
}

function clearOtp(user) {
  user.otpHash = undefined;
  user.otpExpires = undefined;
  user.otpPurpose = undefined;
  user.otpAttempts = 0;
  user.otpPrevHashes = [];
}

function codeEmail(title, intro) {
  return code => renderEmail({
    title, intro, code,
    note: 'This code expires in 10 minutes. If you did not request it, you can ignore this message.'
  });
}

async function sendVerificationEmail(email, code) {
  await sendMail({
    to: email,
    subject: 'Your Harborline verification code',
    text: `Your Harborline verification code is ${code}. It expires in 10 minutes.`,
    html: codeEmail('Verify your email', 'Enter this code to finish creating your Harborline account.')(code)
  });
}

async function sendLoginEmail(email, code, isResend = false) {
  await sendMail({
    to: email,
    subject: isResend ? 'Your new Harborline sign-in code' : 'Your Harborline sign-in code',
    text: `Your ${isResend ? 'new ' : ''}Harborline sign-in code is ${code}. It expires in 10 minutes.`,
    html: codeEmail(isResend ? 'Your new sign-in code' : 'Your sign-in code', 'Enter this code to finish signing in to Harborline.')(code)
  });
}

async function sendPasswordResetEmail(email, code) {
  await sendMail({
    to: email,
    subject: 'Reset your Harborline password',
    text: `Your password reset code is ${code}. It expires in 10 minutes.`,
    html: codeEmail('Reset your password', 'Enter this code to choose a new Harborline password.')(code)
  });
}

async function register(req, res) {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');
  const emailOptIn = req.body?.emailOptIn === true;

  if (
    name.length < 2 ||
    !EMAIL_REGEX.test(email) ||
    !isStrongPassword(password, 12)
  ) {
    return res.status(400).json({
      error:
        'Enter your name and a valid email. Passwords need 12+ characters with uppercase, lowercase, number, and special character.'
    });
  }

  if (await User.exists({ email })) {
    return res.status(409).json({
      error: 'An account already uses that email. Try signing in.'
    });
  }

  const code = createOtp();
  const passwordHash = await bcrypt.hash(password, 12);
  const dbSession = await mongoose.startSession();

  let createdUserId;

  try {
    await dbSession.withTransaction(async () => {
      const [user] = await User.create(
        [
          {
            name,
            email,
            passwordHash,
            emailOptIn,
            onboarding: {
              phone: req.body?.phone,
              dateOfBirth: req.body?.dateOfBirth
                ? new Date(req.body.dateOfBirth)
                : undefined,
              nationality: req.body?.nationality,
              countryOfResidence: req.body?.countryOfResidence,
              streetAddress: req.body?.streetAddress,
              city: req.body?.city,
              region: req.body?.region,
              postalCode: req.body?.postalCode,
              addressCountry: req.body?.addressCountry,
              employmentStatus: req.body?.employmentStatus,
              sourceOfFunds: req.body?.sourceOfFunds,
              monthlyDeposits: req.body?.monthlyDeposits,
              accountPurpose: req.body?.accountPurpose,
              taxResidence: req.body?.taxResidence,
              termsAcceptedAt: req.body?.termsAccepted
                ? new Date()
                : undefined
            },
            otpPurpose: 'signup',
            otpHash: hashOtp(code),
            otpExpires: new Date(Date.now() + OTP_EXPIRY_MS),
            otpAttempts: 0
          }
        ],
        { session: dbSession }
      );

      createdUserId = user._id;

      await Account.create(
        [
          {
            userId: user._id,
            accountNumber: await createAccountNumber(),
            accountType: 'checking',
            nickname: 'Everyday Checking'
          }
        ],
        { session: dbSession }
      );

      // FIX: ordered: true is required for multiple documents
      // created with a MongoDB session.
      await Card.create(
        [
          {
            userId: user._id,
            cardType: 'debit',
            last4: String(crypto.randomInt(0, 10000)).padStart(4, '0')
          },
          {
            userId: user._id,
            cardType: 'credit',
            last4: String(crypto.randomInt(0, 10000)).padStart(4, '0'),
            creditLimitCents: 500000
          }
        ],
        {
          session: dbSession,
          ordered: true
        }
      );
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        error: 'An account already uses that email. Try signing in.'
      });
    }

    throw error;
  } finally {
    await dbSession.endSession();
  }

  try {
    await sendVerificationEmail(email, code);
  } catch (error) {
    console.error('[authController] Registration email failed:', error.message);

    // Remove the pending registration if its verification email could
    // not be sent, preserving the behavior of your original controller.
    if (createdUserId) {
      await Promise.all([
        Account.deleteMany({ userId: createdUserId }),
        Card.deleteMany({ userId: createdUserId }),
        User.deleteOne({ _id: createdUserId, verified: false })
      ]);
    }

    throw error;
  }

  req.session.pendingEmail = email;

  return res.status(201).json({
    message: 'Account created. Enter the code we emailed you.',
    ...localOtp(code)
  });
}

async function resendOtp(req, res) {
  const email = normalizeEmail(req.body?.email || req.session.pendingEmail);

  const user = await User.findOne({ email }).select(
    '+otpHash +otpExpires +otpAttempts +otpPurpose +otpPrevHashes'
  );

  if (!user || user.verified) {
    return res.json({
      message: 'If the account is awaiting verification, a fresh code has been sent.'
    });
  }

  const code = createOtp();

  setOtp(user, code, 'signup');
  await user.save();

  await sendVerificationEmail(email, code);

  return res.json({
    message: 'If the account is awaiting verification, a fresh code has been sent.',
    ...localOtp(code)
  });
}

async function verifyOtp(req, res) {
  const email = normalizeEmail(req.body?.email || req.session.pendingEmail);
  const code = String(req.body?.code || '').trim();

  const user = await User.findOne({ email }).select(
    '+otpHash +otpExpires +otpAttempts +otpPurpose +otpPrevHashes'
  );

  const valid = isValidOtp(user, code, 'signup');

  if (!valid) {
    const message = otpMessage(user, code, 'signup', 'That code is incorrect. Check the newest email and try again.');
    if (user && !user.verified) {
      user.otpAttempts = (user.otpAttempts || 0) + 1;
      await user.save();
    }

    return res.status(400).json({
      error: message
    });
  }

  user.verified = true;
  clearOtp(user);

  await user.save();

  const sessionInfo = await establishSession(req, user, { welcome: true });

  return res.json({
    user: safeUser(user),
    csrf: sessionInfo.csrf
  });
}

async function login(req, res) {
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');

  const user = await User.findOne({ email }).select('+passwordHash');

  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    logAttempt(req, email, false, user ? 'bad_password' : 'unknown_email');
    return res.status(401).json({
      error: 'Email or password is incorrect.'
    });
  }

  logAttempt(req, email, true, 'password_ok');

  if (user.closedAt) {
    return res.status(403).json({ error: 'This account has been closed. Please contact Harborline support.' });
  }

  if (!user.verified) {
    return res.status(403).json({
      error: 'Verify your email before signing in.'
    });
  }

  if (!user.totpEnabled && user.role === 'customer' && await require('./trustController').isTrusted(req, user)) {
    const info = await establishSession(req, user);
    return res.json({ user: safeUser(user), csrf: info.csrf, trusted: true });
  }

  if (user.totpEnabled) {
    req.session.pendingAuthEmail = user.email;
    req.session.pendingTotp = user.email;
    return res.json({ requiresOtp: true, method: 'totp', email: user.email, message: 'Enter the 6-digit code from your authenticator app.' });
  }

  const code = createOtp();

  setOtp(user, code, 'login');
  await user.save();

  await sendLoginEmail(user.email, code);

  req.session.pendingAuthEmail = user.email;

  return res.json({
    requiresOtp: true,
    email: user.email,
    message: 'Enter the sign-in code sent to your email.',
    ...localOtp(code)
  });
}

async function verifyLoginOtp(req, res) {
  const email = normalizeEmail(
    req.body?.email || req.session.pendingAuthEmail
  );

  const code = String(req.body?.code || '').trim();

  if (req.session.pendingTotp && req.session.pendingTotp === email) {
    const tUser = await User.findOne({ email }).select('+totpSecretEnc +totpLastStep +totpFailed +totpLockedUntil +backupCodeHashes');
    if (!tUser || !tUser.totpEnabled) return res.status(400).json({ error: 'Start the sign-in again.' });
    const result = await require('./securityController').checkSecondFactor(tUser, code);
    if (!result.ok) return res.status(result.locked ? 423 : 400).json({ error: result.locked ? 'Too many wrong codes. Try again in 15 minutes.' : 'That code is not correct. Check your authenticator app and try again.' });
    delete req.session.pendingTotp;
    const info = await establishSession(req, tUser);
    if (req.body?.trust === true) await require('./trustController').addTrusted(req, res, tUser).catch(() => {});
    return res.json({ user: safeUser(tUser), csrf: info.csrf });
  }

  const user = await User.findOne({ email }).select(
    '+otpHash +otpExpires +otpAttempts +otpPurpose +otpPrevHashes'
  );
  if (user && user.totpEnabled) return res.status(400).json({ error: 'Sign in again with your password.' });

  const valid = isValidOtp(user, code, 'login');

  if (!valid) {
    const message = otpMessage(user, code, 'login', 'That code is incorrect. Check the newest email and try again.');
    if (user) {
      user.otpAttempts = (user.otpAttempts || 0) + 1;
      await user.save();
    }

    return res.status(400).json({
      error: message
    });
  }

  clearOtp(user);
  await user.save();

  const sessionInfo = await establishSession(req, user);
  if (req.body?.trust === true && user.role === 'customer') await require('./trustController').addTrusted(req, res, user).catch(() => {});

  return res.json({
    user: safeUser(user),
    csrf: sessionInfo.csrf
  });
}

async function resendLoginOtp(req, res) {
  const email = normalizeEmail(
    req.body?.email || req.session.pendingAuthEmail
  );

  const user = await User.findOne({ email }).select(
    '+otpHash +otpExpires +otpAttempts +otpPurpose +otpPrevHashes'
  );

  if (!user || !user.verified || user.otpPurpose !== 'login') {
    return res.json({
      message: 'If a sign-in is pending, a new code has been sent.'
    });
  }

  const code = createOtp();

  setOtp(user, code, 'login');
  await user.save();

  await sendLoginEmail(email, code, true);

  return res.json({
    message: 'If a sign-in is pending, a new code has been sent.',
    ...localOtp(code)
  });
}

async function requestPasswordReset(req, res) {
  const email = normalizeEmail(req.body?.email);

  const user = await User.findOne({ email });

  if (!user || !user.verified) {
    return res.json({
      message: 'If the account exists, a reset code has been sent.'
    });
  }

  const code = createOtp();

  setOtp(user, code, 'reset');
  await user.save();

  await sendPasswordResetEmail(user.email, code);

  return res.json({
    message: 'If the account exists, a reset code has been sent.',
    ...localOtp(code)
  });
}

async function resetPassword(req, res) {
  const email = normalizeEmail(req.body?.email);
  const code = String(req.body?.code || '').trim();
  const password = String(req.body?.password || '');

  if (!isStrongPassword(password, 12)) {
    return res.status(400).json({
      error:
        'Choose a password with 12+ characters, including uppercase, lowercase, number, and special character.'
    });
  }

  const user = await User.findOne({ email }).select(
    '+otpHash +otpExpires +otpAttempts +otpPurpose +otpPrevHashes'
  );

  const valid = isValidOtp(user, code, 'reset');

  if (!valid) {
    const message = otpMessage(user, code, 'reset', 'That code is incorrect. Check the newest email and try again.');
    if (user) {
      user.otpAttempts = (user.otpAttempts || 0) + 1;
      await user.save();
    }

    return res.status(400).json({
      error: message
    });
  }

  user.passwordHash = await bcrypt.hash(password, 12);
  clearOtp(user);

  await user.save();

  const sessions = await DeviceSession.find({ userId: user._id })
    .select('sessionId')
    .lean();

  if (sessions.length) {
    await mongoose.connection
      .collection('web_sessions')
      .deleteMany({
        _id: {
          $in: sessions.map(item => item.sessionId)
        }
      });
  }

  await DeviceSession.deleteMany({ userId: user._id });

  return res.json({
    message: 'Password updated. Sign in with your new password.'
  });
}

function logout(req, res) {
  const sessionId = req.sessionID;

  DeviceSession.deleteOne({ sessionId })
    .catch(() => {})
    .then(() => {
      req.session.destroy(() => {
        res.clearCookie('harborline.sid');
        res.json({ ok: true });
      });
    });
}

module.exports = {
  register,
  resendOtp,
  verifyOtp,
  login,
  verifyLoginOtp,
  resendLoginOtp,
  requestPasswordReset,
  resetPassword,
  logout
};