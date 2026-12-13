const path = require('path');
const express = require('express');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const helmet = require('helmet');
const authRoutes = require('./routes/authRoutes');
const customerRoutes = require('./routes/customerRoutes');
const adminRoutes = require('./routes/adminRoutes');
const maintenanceRoutes = require('./routes/maintenanceRoutes');
const supportRoutes = require('./routes/supportRoutes');
const { apiLimiter } = require('./middleware/rateLimiters');
const { attachCsrfRoutes, requireSameOriginAndCsrf } = require('./middleware/csrfProtection');
const { isAllowedOrigin } = require('./utils/origins');
const { backgroundJobs } = require('./services/scheduledTransferService');

function createApp() {
  const app = express();
  const isProduction = process.env.NODE_ENV === 'production';
  app.set('trust proxy', 1);
  app.set('etag', false);
  // Stay signed in until the customer signs out (renewed on every visit).
  const SESSION_MS = 1000 * 60 * 60 * 24 * 30;

  // Allow the deployed Netlify frontend(s) to call this API with session cookies.
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token');
    }
    if (req.method === 'OPTIONS') {
      if (!origin || !isAllowedOrigin(origin)) return res.sendStatus(403);
      return res.sendStatus(204);
    }
    next();
  });

  // Lightweight check for hosting health monitors and uptime pings (no database or session needed).
  app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

  app.use(helmet({ contentSecurityPolicy: { directives: {
    defaultSrc: ["'self'"],
    styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    fontSrc: ["'self'", 'https://fonts.gstatic.com'],
    scriptSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'],
    connectSrc: ["'self'", 'https://harborline-bank.onrender.com']
  } } }));
  app.use('/api/kyc', express.json({ limit: '1mb' }));
  app.use('/api/loan-docs', express.json({ limit: '3mb' }));
  app.use(express.json({ limit: '20kb' }));
  app.use(session({
    store: MongoStore.create({
      mongoUrl: process.env.MONGODB_URI,
      collectionName: 'web_sessions',
      mongoOptions: { maxPoolSize: 5 },
      ttl: SESSION_MS / 1000,
      touchAfter: 15 * 60,
      autoRemove: 'native'
    }),
    name: 'harborline.sid',
    secret: process.env.SESSION_SECRET,
    resave: false,
    rolling: true,
    saveUninitialized: false,
    cookie: { httpOnly: true, secure: isProduction, sameSite: isProduction ? 'none' : 'lax', maxAge: SESSION_MS }
  }));

  // Account data must never be cached by the browser or a CDN.
  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); res.vary('Cookie'); next(); });

  // Public API for developers (Bearer key, no cookies, no CSRF) and the public status check.
  const dev = require('./controllers/developerController');
  const { requireApiKey, apiKeyLimiter } = require('./middleware/apiKeyAuth');
  const v1 = express.Router();
  v1.use(apiKeyLimiter, requireApiKey);
  v1.get('/me', dev.me); v1.get('/transactions', dev.transactions);
  v1.get('/payment-links', dev.listLinks); v1.post('/payment-links', dev.createLink); v1.get('/payment-links/:slug', dev.getLink);
  app.use('/api/v1', v1);
  app.get('/api/status', require('./controllers/opsController').status);

  app.get('/api/csrf', attachCsrfRoutes);
  app.use(requireSameOriginAndCsrf);
  app.use('/api', apiLimiter);
  app.use('/api', (req, res, next) => { backgroundJobs().catch(error => console.error('Background jobs failed:', error)); next(); });
  app.use('/api', authRoutes);
  app.use('/api', supportRoutes);
  app.use('/api', customerRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/maintenance', maintenanceRoutes);
  app.use('/api', (err, req, res, next) => {
    console.error(err);
    if ((err.status || 500) >= 500) { try { require('./models/ErrorLog').create({ message: String(err.message).slice(0, 500), stack: String(err.stack || '').slice(0, 2000), method: req.method, path: String(req.originalUrl || '').split('?')[0].slice(0, 200), status: err.status || 500, userId: /^[a-f0-9]{24}$/.test(String(req.session?.user?.id)) ? req.session.user.id : undefined }).catch(() => {}); } catch (e) { /* logging must never break a response */ } }
    if (res.headersSent) return next(err);
    if (err.name === 'CastError') { err.status = 400; err.message = 'That request was not valid.'; }
    const safe = err.code === 'EMAIL_DELIVERY' || (err.status && err.status < 500 && err.expose !== false);
    res.status(err.status || 500).json({ error: safe ? err.message : 'Something went wrong. Please try again.' });
  });

  app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: isProduction ? '1h' : 0 }));
  app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
  return app;
}

module.exports = { createApp };
