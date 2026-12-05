const test = require('node:test');
const assert = require('node:assert/strict');
const lending = require('../controllers/lendingController');

function call(query) { return new Promise(resolve => { const res = { status() { return this; }, json(o) { resolve(o); return this; } }; lending.quote({ query }, res); }); }
test('loan quote uses the standard amortisation formula', async () => {
  const q = await call({ amount: '1000', months: '12' });
  assert.equal(q.apr, 12);
  assert.equal(q.monthly, '88.85');
});
test('loan quote rejects a term that is too short or too long', async () => {
  assert.ok((await call({ amount: '1000', months: '2' })).error);
  assert.ok((await call({ amount: '1000', months: '61' })).error);
  assert.ok((await call({ amount: 'abc', months: '12' })).error);
});
