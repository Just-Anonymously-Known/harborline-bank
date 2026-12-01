const crypto = require('crypto');
function secret() { return String(process.env.SESSION_SECRET || 'harborline-dev-secret'); }
function b64(buf) { return Buffer.from(buf).toString('base64url'); }
// Signed, expiring token that lets a customer lock their own account from a sign-in email.
function makeLockToken(userId, ttlMs = 48 * 3600 * 1000) {
  const body = b64(JSON.stringify({ u: String(userId), e: Date.now() + ttlMs }));
  const sig = b64(crypto.createHmac('sha256', secret()).update('lock.' + body).digest());
  return `${body}.${sig}`;
}
function readLockToken(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const want = b64(crypto.createHmac('sha256', secret()).update('lock.' + body).digest());
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const data = JSON.parse(Buffer.from(body, 'base64url').toString()); return data.e > Date.now() ? String(data.u) : null; } catch { return null; }
}
module.exports = { makeLockToken, readLockToken };
