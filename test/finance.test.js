const test = require('node:test');
const assert = require('node:assert/strict');
const { cents, money, fmtMoney } = require('../utils/finance');

test('cents() accepts normal amounts and rejects bad ones', () => {
  assert.equal(cents('12.34'), 1234);
  assert.equal(cents('0.1'), 10);
  assert.equal(cents('100'), 10000);
  for (const bad of ['', '0', '-5', '1.234', 'abc', '1e3', null, undefined, '9999999999']) assert.equal(cents(bad), null, 'rejects ' + bad);
});
test('money() and fmtMoney() format cents', () => {
  assert.equal(money(1234), '12.34');
  assert.equal(money(5), '0.05');
  assert.match(fmtMoney(123456), /1,?234\.56/);
});
