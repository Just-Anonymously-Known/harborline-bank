const crypto = require('crypto');

function key() {
  return crypto.createHash('sha256').update(String(process.env.DATA_ENC_KEY || process.env.SESSION_SECRET || 'harborline-local-key')).digest();
}

function seal(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map(part => part.toString('base64')).join('.');
}

function open(blob) {
  const [iv, tag, enc] = String(blob).split('.').map(part => Buffer.from(part, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

module.exports = { seal, open };
