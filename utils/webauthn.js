const crypto = require('crypto');
const { decode, decodeItem } = require('./cbor');

const b64u = buf => Buffer.from(buf).toString('base64url');
const fromB64u = text => Buffer.from(String(text || ''), 'base64url');
const sha256 = data => crypto.createHash('sha256').update(data).digest();

function newChallenge() { return b64u(crypto.randomBytes(32)); }

function parseClientData(clientDataJSON, expectedType, expectedChallenge, isAllowedOrigin) {
  const raw = fromB64u(clientDataJSON);
  let data;
  try { data = JSON.parse(raw.toString('utf8')); } catch { throw new Error('Unreadable biometric response.'); }
  if (data.type !== expectedType) throw new Error('Unexpected biometric response type.');
  if (!expectedChallenge || data.challenge !== expectedChallenge) throw new Error('This biometric check expired. Try again.');
  if (!isAllowedOrigin(data.origin)) throw new Error('This biometric check came from an unknown site.');
  return { raw, data };
}

function parseAuthData(buf) {
  if (buf.length < 37) throw new Error('Invalid authenticator data.');
  const out = { rpIdHash: buf.subarray(0, 32), flags: buf[32], counter: buf.readUInt32BE(33) };
  out.userPresent = !!(out.flags & 1); out.userVerified = !!(out.flags & 4);
  if (out.flags & 64) {
    const idLen = buf.readUInt16BE(53);
    out.credentialId = Buffer.from(buf.subarray(55, 55 + idLen));
    const [cose] = decodeItem(buf, 55 + idLen);
    out.cose = cose;
  }
  return out;
}

function coseToPublicKey(cose) {
  const kty = cose.get(1), alg = cose.get(3);
  let key;
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(cose.get(-2)), y: b64u(cose.get(-3)) }, format: 'jwk' });
  } else if (kty === 3 && alg === -257) {
    key = crypto.createPublicKey({ key: { kty: 'RSA', n: b64u(cose.get(-1)), e: b64u(cose.get(-2)) }, format: 'jwk' });
  } else throw new Error('This device uses an unsupported key type.');
  return { alg, pem: key.export({ type: 'spki', format: 'pem' }) };
}

// Registration: returns { credentialId, publicKeyPem, alg, counter }
function verifyRegistration({ response, challenge, rpId, isAllowedOrigin }) {
  parseClientData(response.clientDataJSON, 'webauthn.create', challenge, isAllowedOrigin);
  const att = decode(fromB64u(response.attestationObject));
  const authData = parseAuthData(att.get('authData'));
  if (!authData.rpIdHash.equals(sha256(rpId))) throw new Error('This biometric key belongs to a different site.');
  if (!authData.userPresent || !authData.userVerified) throw new Error('Fingerprint or face check was not completed.');
  if (!authData.credentialId || !authData.cose) throw new Error('No biometric key was returned.');
  const { alg, pem } = coseToPublicKey(authData.cose);
  return { credentialId: b64u(authData.credentialId), publicKeyPem: pem, alg, counter: authData.counter };
}

// Authentication: returns the new counter
function verifyAssertion({ response, challenge, rpId, isAllowedOrigin, publicKeyPem, storedCounter }) {
  const { raw } = parseClientData(response.clientDataJSON, 'webauthn.get', challenge, isAllowedOrigin);
  const authBuf = fromB64u(response.authenticatorData);
  const authData = parseAuthData(authBuf);
  if (!authData.rpIdHash.equals(sha256(rpId))) throw new Error('This biometric key belongs to a different site.');
  if (!authData.userPresent || !authData.userVerified) throw new Error('Fingerprint or face check was not completed.');
  const ok = crypto.verify('sha256', Buffer.concat([authBuf, sha256(raw)]), publicKeyPem, fromB64u(response.signature));
  if (!ok) throw new Error('Biometric check failed.');
  if (authData.counter !== 0 || storedCounter) {
    if (authData.counter <= storedCounter) throw new Error('This biometric key looks cloned and was refused.');
  }
  return authData.counter;
}

module.exports = { b64u, fromB64u, sha256, newChallenge, verifyRegistration, verifyAssertion };
