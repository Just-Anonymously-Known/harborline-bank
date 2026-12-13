const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../services/loanService');

test('monthly payment uses the standard formula', () => {
  assert.equal(L.monthlyPayment(100000, 12, 12), 8885);
  assert.equal(L.monthlyPayment(120000, 0, 12), 10000);
});
test('loan type changes the rate, never below 1%', () => {
  const base = L.aprFor('personal');
  assert.equal(L.aprFor('education'), base - 3);
  assert.equal(L.aprFor('emergency'), base + 2);
  assert.equal(L.aprFor('nonsense'), base);
});
test('schedule ends at exactly zero and covers the principal', () => {
  const rows = L.schedule(250000, 14, 18, new Date('2026-01-31T00:00:00Z'));
  assert.equal(rows.length, 18);
  assert.equal(rows[17].balanceCents, 0);
  assert.equal(rows.reduce((s, r) => s + r.principalCents, 0), 250000);
  assert.ok(rows.every(r => r.interestCents >= 0 && r.paymentCents > 0));
});
test('schedule marks paid, overdue and upcoming rows', () => {
  const rows = L.schedule(100000, 12, 6, new Date('2026-01-01T00:00:00Z'), 2, new Date('2026-04-15T00:00:00Z'));
  assert.deepEqual(rows.map(r => r.status), ['paid', 'paid', 'overdue', 'upcoming', 'upcoming', 'upcoming']);
});
test('early payoff charges only the remaining principal', () => {
  const loan = { principalCents: 100000, aprPercent: 12, termMonths: 12, monthlyCents: 8885, totalCents: 106620, outstandingCents: 106620 - 8885 * 3, paidCents: 8885 * 3, disbursedAt: new Date('2026-01-01T00:00:00Z'), lateFeesCents: 0 };
  const p = L.payoff(loan);
  assert.equal(p.amountCents, 76108);
  assert.equal(p.savedCents, loan.outstandingCents - 76108);
  assert.ok(p.savedCents > 0);
});
test('due state: grace period before a loan counts as late', () => {
  const loan = { termMonths: 12, paidCents: 0, monthlyCents: 8885, disbursedAt: new Date('2026-01-01T00:00:00Z') };
  assert.equal(L.dueState(loan, new Date('2026-01-20T00:00:00Z')).overdue, false);
  assert.equal(L.dueState(loan, new Date('2026-02-03T00:00:00Z')).pastGrace, false);
  assert.equal(L.dueState(loan, new Date('2026-02-06T00:00:00Z')).pastGrace, true);
  assert.equal(L.dueState({ ...loan, paidCents: 8885 }, new Date('2026-02-06T00:00:00Z')).index, 1);
});
test('late fee is 5% of the instalment with a $5 floor', () => {
  assert.equal(L.lateFeeFor(200000), 10000);
  assert.equal(L.lateFeeFor(2000), 500);
});
const base = { monthlyIncomeCents: 400000, monthlyExpensesCents: 150000, monthlyPaymentCents: 20000, employmentStatus: 'employed', kycApproved: true, accountAgeDays: 120, balanceCents: 100000, amountCents: 300000 };
test('strong applicant is recommended for approval', () => {
  const a = L.assess(base); assert.equal(a.recommendation, 'approve'); assert.ok(a.score >= 70);
});
test('unaffordable, unverified applicant is recommended for decline', () => {
  const a = L.assess({ ...base, monthlyExpensesCents: 400000, employmentStatus: 'unemployed', kycApproved: false, accountAgeDays: 2, balanceCents: 0 });
  assert.equal(a.recommendation, 'decline'); assert.ok(a.reasons.length >= 3);
});
test('late history and holds lower the score; guarantor and documents raise it', () => {
  const clean = L.assess(base).score;
  assert.ok(L.assess({ ...base, lateLoans: 1, holds90: 2 }).score < clean);
  const mid = { ...base, monthlyExpensesCents: 330000, employmentStatus: 'student', kycApproved: false, accountAgeDays: 10, balanceCents: 0 };
  assert.ok(L.assess({ ...mid, guarantorAccepted: true, documents: 2 }).score > L.assess(mid).score);
});
test('score stays between 0 and 100', () => {
  const lo = L.assess({ ...base, monthlyIncomeCents: 0, monthlyExpensesCents: 0, employmentStatus: 'unemployed', kycApproved: false, accountAgeDays: 0, lateLoans: 5, holds90: 9 }).score;
  const hi = L.assess({ ...base, paidLoans: 9, guarantorAccepted: true, documents: 3 }).score;
  assert.ok(lo >= 0 && hi <= 100);
});
test('agreement text states the key numbers', () => {
  const t = L.agreementText({ principalCents: 100000, loanType: 'business', aprPercent: 11, termMonths: 12, monthlyCents: 8800, totalCents: 105600 }).join(' ');
  assert.match(t, /\$1000\.00/); assert.match(t, /11%/); assert.match(t, /12 months/); assert.match(t, /late fee/i);
});
