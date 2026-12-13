// Replaces the old lending tests (loans moved to services/loanService.js; see loanService.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../services/loanService');

test('monthly payment is zero-interest division when the rate is 0', () => {
  assert.equal(L.monthlyPayment(120000, 0, 12), 10000);
});
test('a loan of a given term never has a negative payment', () => {
  for (const n of [3, 12, 60]) assert.ok(L.monthlyPayment(500000, 12, n) > 0);
});
