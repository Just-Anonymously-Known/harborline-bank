const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { cardDue, nextDate } = require('../services/automationService');
const { riskScore } = require('../controllers/opsController');
const { cleanTags } = require('../controllers/ledgerToolsController');
const { sign } = require('../services/webhookService');
const { hashKey } = require('../middleware/apiKeyAuth');

test('credit card minimum payment is 5% with a $25 floor, never above the balance', () => {
  assert.equal(cardDue(0).minimumCents, 0);
  assert.equal(cardDue(100000).minimumCents, 5000);
  assert.equal(cardDue(20000).minimumCents, 2500);
  assert.equal(cardDue(1500).minimumCents, 1500);
});
test('credit card due date is the 25th', () => {
  assert.equal(cardDue(1, new Date('2026-12-05T10:00:00Z')).dueKey, '2026-12');
  assert.equal(cardDue(1, new Date('2026-12-26T10:00:00Z')).dueKey, '2027-01');
});
test('auto-save schedule moves forward a week or a month', () => {
  assert.equal(nextDate(new Date('2026-12-05T00:00:00Z'), 'weekly').toISOString().slice(0, 10), '2026-12-12');
  assert.equal(nextDate(new Date('2026-12-05T00:00:00Z'), 'monthly').toISOString().slice(0, 10), '2027-01-05');
});
test('risk score adds up and is capped at 100', () => {
  assert.equal(riskScore({ failed: 0, holds: 0, big: 0, disputes: 0, kyc: true }), 0);
  assert.equal(riskScore({ failed: 2, holds: 1, big: 0, disputes: 0, kyc: false }), 35);
  assert.equal(riskScore({ failed: 50, holds: 9, big: 9, disputes: 9, kyc: false }), 100);
});
test('tags are cleaned, limited and de-duplicated', () => {
  assert.deepEqual(cleanTags('rent, Rent,  food ,,food'), ['rent', 'Rent', 'food']);
  assert.equal(cleanTags('a,b,c,d,e,f,g').length, 5);
  assert.ok(cleanTags('x'.repeat(50))[0].length <= 20);
  assert.ok(!cleanTags('<script>')[0].includes('<'));
});
test('webhook signature matches an independent HMAC', () => {
  const expected = crypto.createHmac('sha256', 'whsec_x').update('123.{"a":1}').digest('hex');
  assert.equal(sign('whsec_x', 123, '{"a":1}'), expected);
});
test('API keys are stored only as a hash', () => {
  const h = hashKey('hbk_abc');
  assert.equal(h.length, 64);
  assert.notEqual(h, 'hbk_abc');
  assert.equal(h, hashKey('hbk_abc'));
});
