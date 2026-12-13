// Loan rules that need no database, so they can be tested on their own.
const BASE_APR = () => Number(process.env.LOAN_APR) || 12;
// Each loan type shifts the base rate (percentage points). Education is cheapest, emergency dearest.
const TYPES = {
  personal: { label: 'Personal', adj: 0 },
  business: { label: 'Business', adj: -1 },
  education: { label: 'Education', adj: -3 },
  home: { label: 'Home improvement', adj: -1 },
  emergency: { label: 'Emergency', adj: 2 }
};
const aprFor = type => Math.max(1, Math.round((BASE_APR() + (TYPES[type] ? TYPES[type].adj : 0)) * 100) / 100);
function monthlyPayment(principal, apr, n) {
  const r = apr / 1200; if (!r) return Math.ceil(principal / n);
  return Math.ceil(principal * r / (1 - Math.pow(1 + r, -n)));
}
const addMonths = (d, n) => { const x = new Date(d); x.setUTCMonth(x.getUTCMonth() + n); return x; };
// Full month-by-month plan. The final payment absorbs rounding so the balance ends at exactly 0.
function schedule(principal, apr, n, startDate, paidInstallments = 0, now = new Date()) {
  const rows = []; let bal = principal; const m = monthlyPayment(principal, apr, n), r = apr / 1200;
  for (let i = 1; i <= n; i++) {
    const interest = Math.round(bal * r); let pay = i === n ? bal + interest : m; if (pay > bal + interest) pay = bal + interest;
    const princ = pay - interest; bal = Math.max(0, bal - princ);
    const due = addMonths(startDate, i);
    rows.push({ n: i, dueDate: due, paymentCents: pay, interestCents: interest, principalCents: princ, balanceCents: bal, status: i <= paidInstallments ? 'paid' : due < now ? 'overdue' : 'upcoming' });
  }
  return rows;
}
// How many full instalments the customer has covered.
const installmentsPaid = (paidCents, monthlyCents) => monthlyCents ? Math.floor(paidCents / monthlyCents) : 0;
// Paying everything now: the remaining principal after the instalments already covered. Interest not yet earned is saved.
function payoff(loan) {
  const rows = schedule(loan.principalCents, loan.aprPercent, loan.termMonths, loan.disbursedAt || new Date());
  const k = Math.min(loan.termMonths, installmentsPaid(loan.paidCents, loan.monthlyCents));
  const principalLeft = k === 0 ? loan.principalCents : rows[k - 1].balanceCents;
  const amount = Math.min(loan.outstandingCents, principalLeft + (loan.lateFeesCents ? loan.lateFeesCents : 0));
  return { amountCents: amount, savedCents: Math.max(0, loan.outstandingCents - amount) };
}
const LATE_GRACE_DAYS = 3;
const lateFeeFor = monthlyCents => Math.max(500, Math.round(monthlyCents * 0.05));
// Which instalment is due next, and whether it is past the grace period.
function dueState(loan, now = new Date()) {
  const k = Math.min(loan.termMonths - 1, installmentsPaid(loan.paidCents, loan.monthlyCents));
  const due = addMonths(loan.disbursedAt, k + 1);
  const daysLate = Math.floor((now - due) / 86400000);
  return { index: k, due, overdue: now > due, daysLate: Math.max(0, daysLate), pastGrace: daysLate > LATE_GRACE_DAYS };
}
/* ---- affordability and risk assessment (explainable, shown to the admin) ---- */
function assess(i) {
  let score = 50; const reasons = [];
  const net = (i.monthlyIncomeCents || 0) - (i.monthlyExpensesCents || 0);
  const ratio = net > 0 ? i.monthlyPaymentCents / net : 9;
  if (net <= 0) { score -= 40; reasons.push('Declared expenses are as high as income'); }
  else if (ratio <= 0.3) { score += 25; reasons.push('Repayment is ' + Math.round(ratio * 100) + '% of spare income: comfortable'); }
  else if (ratio <= 0.45) { score += 10; reasons.push('Repayment is ' + Math.round(ratio * 100) + '% of spare income: manageable'); }
  else if (ratio <= 0.6) { score -= 10; reasons.push('Repayment is ' + Math.round(ratio * 100) + '% of spare income: tight'); }
  else { score -= 30; reasons.push('Repayment is ' + Math.round(ratio * 100) + '% of spare income: too high'); }
  const emp = { employed: [12, 'Employed'], self_employed: [8, 'Self-employed'], retired: [6, 'Retired with income'], student: [-2, 'Student'], unemployed: [-15, 'No employment'] }[i.employmentStatus];
  if (emp) { score += emp[0]; reasons.push(emp[1] + (emp[0] >= 0 ? ' (+' : ' (') + emp[0] + ')'); }
  if (i.kycApproved) { score += 10; reasons.push('Identity verified'); } else { score -= 10; reasons.push('Identity not verified'); }
  if (i.accountAgeDays >= 90) { score += 8; reasons.push('Account older than 90 days'); } else if (i.accountAgeDays >= 30) score += 4; else if (i.accountAgeDays < 7) { score -= 8; reasons.push('Account is under a week old'); }
  if (i.balanceCents >= (i.monthlyPaymentCents || 0) * 2) { score += 6; reasons.push('Checking balance covers two repayments'); }
  if (i.paidLoans) { const b = Math.min(16, i.paidLoans * 8); score += b; reasons.push(i.paidLoans + ' earlier loan(s) fully repaid (+' + b + ')'); }
  if (i.lateLoans) { const b = Math.min(20, i.lateLoans * 10); score -= b; reasons.push('Late payments on earlier loans (-' + b + ')'); }
  if (i.holds90) { const b = Math.min(15, i.holds90 * 5); score -= b; reasons.push(i.holds90 + ' held payment(s) in 90 days (-' + b + ')'); }
  if (i.guarantorAccepted) { score += 6; reasons.push('Guarantor agreed (+6)'); }
  if (i.documents) { score += 4; reasons.push('Supporting documents provided (+4)'); }
  if (i.monthlyIncomeCents && i.amountCents / (i.monthlyIncomeCents * 12) > 5) { score -= 10; reasons.push('Amount is over five times yearly income (-10)'); }
  score = Math.max(0, Math.min(100, Math.round(score)));
  return { score, recommendation: score >= 70 ? 'approve' : score >= 45 ? 'review' : 'decline', ratio: Math.round(Math.min(ratio, 9) * 100) / 100, reasons };
}
const agreementText = l => [
  'Loan agreement between Harborline ("the bank") and the borrower.',
  'Amount borrowed: $' + (l.principalCents / 100).toFixed(2) + ' (' + (TYPES[l.loanType]?.label || 'Personal') + ' loan).',
  'Annual interest rate: ' + l.aprPercent + '%, term: ' + l.termMonths + ' months, monthly payment: $' + (l.monthlyCents / 100).toFixed(2) + ', total to repay: $' + (l.totalCents / 100).toFixed(2) + '.',
  'Payments are due on the same day each month, starting one month after the money is paid out. Payments are taken from your checking account if you turn on automatic payments; otherwise you pay on the Loans page.',
  'If an instalment is more than ' + LATE_GRACE_DAYS + ' days late, a late fee of 5% of the instalment (at least $5) is added once for that instalment.',
  'You may repay the whole loan early. The amount you owe is then the remaining principal and interest not yet earned is not charged.',
  'The bank may decline, change or cancel an offer before the money is paid out. An unaccepted offer expires after 7 days.',
  'By accepting you confirm that the information you gave is true and that you can afford the payments.'
];
module.exports = { TYPES, aprFor, monthlyPayment, schedule, installmentsPaid, payoff, lateFeeFor, dueState, assess, agreementText, addMonths, LATE_GRACE_DAYS };
