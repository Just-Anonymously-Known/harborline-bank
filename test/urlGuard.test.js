const test = require('node:test');
const assert = require('node:assert/strict');
const { checkWebhookUrl, privateIp } = require('../utils/urlGuard');

test('webhook URLs must be public https', () => {
  assert.equal(checkWebhookUrl('https://example.com/hook'), '');
  for (const bad of ['http://example.com', 'https://localhost/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://192.168.1.2/x', 'https://169.254.169.254/latest', 'https://user:pw@example.com', 'ftp://example.com', 'not a url', 'https://db.internal/x'])
    assert.notEqual(checkWebhookUrl(bad), '', 'blocks ' + bad);
});
test('private address detection', () => {
  for (const ip of ['10.1.2.3', '127.0.0.1', '172.16.0.1', '172.31.255.1', '192.168.0.1', '169.254.1.1', '100.64.0.1', '::1', 'fd00::1']) assert.equal(privateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '93.184.216.34']) assert.equal(privateIp(ip), false, ip);
});
