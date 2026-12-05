const dns = require('dns').promises;
const net = require('net');
// Reject addresses that point inside our own network (private, loopback, link-local).
function privateIp(ip) {
  if (net.isIPv6(ip)) { const x = ip.toLowerCase(); return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80') || x.startsWith('::ffff:') && privateIp(x.slice(7)); }
  const p = ip.split('.').map(Number); if (p.length !== 4 || p.some(n => !(n >= 0 && n <= 255))) return true;
  return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
}
function checkWebhookUrl(raw) {
  let u; try { u = new URL(String(raw)); } catch { return 'Enter a full https:// address.'; }
  if (u.protocol !== 'https:') return 'Webhook addresses must start with https://';
  if (u.username || u.password) return 'Remove the username and password from the address.';
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || (net.isIP(h) && privateIp(h))) return 'That address is not allowed.';
  return '';
}
async function resolvesPublic(hostname) {
  if (net.isIP(hostname)) return !privateIp(hostname);
  const all = await dns.lookup(hostname, { all: true });
  return all.length > 0 && all.every(a => !privateIp(a.address));
}
module.exports = { privateIp, checkWebhookUrl, resolvesPublic };
