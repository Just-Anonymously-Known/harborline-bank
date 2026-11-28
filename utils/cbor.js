// Minimal CBOR reader: enough for WebAuthn attestation objects and COSE keys.
function decodeItem(buf, pos = 0) {
  const initial = buf[pos++];
  const major = initial >> 5; let info = initial & 31;
  const readLen = () => {
    if (info < 24) return info;
    if (info === 24) { const v = buf[pos]; pos += 1; return v; }
    if (info === 25) { const v = buf.readUInt16BE(pos); pos += 2; return v; }
    if (info === 26) { const v = buf.readUInt32BE(pos); pos += 4; return v; }
    if (info === 27) { const v = Number(buf.readBigUInt64BE(pos)); pos += 8; return v; }
    throw new Error('Unsupported CBOR length');
  };
  if (major === 7) {
    if (info === 20) return [false, pos]; if (info === 21) return [true, pos]; if (info === 22 || info === 23) return [null, pos];
    throw new Error('Unsupported CBOR simple value');
  }
  const len = readLen();
  if (major === 0) return [len, pos];
  if (major === 1) return [-1 - len, pos];
  if (major === 2) { const v = buf.subarray(pos, pos + len); return [Buffer.from(v), pos + len]; }
  if (major === 3) return [buf.toString('utf8', pos, pos + len), pos + len];
  if (major === 4) { const arr = []; for (let i = 0; i < len; i++) { const [v, p] = decodeItem(buf, pos); arr.push(v); pos = p; } return [arr, pos]; }
  if (major === 5) { const map = new Map(); for (let i = 0; i < len; i++) { const [k, p1] = decodeItem(buf, pos); const [v, p2] = decodeItem(buf, p1); map.set(k, v); pos = p2; } return [map, pos]; }
  throw new Error('Unsupported CBOR type');
}

function decode(buf) { return decodeItem(Buffer.from(buf), 0)[0]; }

module.exports = { decode, decodeItem };
