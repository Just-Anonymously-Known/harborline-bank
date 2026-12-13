const PDFDocument = require('pdfkit');
const Loan = require('../models/Loan');
const LoanDocument = require('../models/LoanDocument');
const User = require('../models/User');
const Account = require('../models/Account');
const TransferHold = require('../models/TransferHold');
const { cents, money, fmtMoney } = require('../utils/finance');
const { notify } = require('../services/notificationService');
const { recordAdminAction } = require('../services/auditService');
const ledger = require('../services/ledgerService');
const L = require('../services/loanService');

const LOAN_MAX = () => Math.round((Number(process.env.LOAN_MAX) || 50000) * 100);
const kycOn = () => String(process.env.LOAN_REQUIRE_KYC || 'off').toLowerCase() === 'on';
const OVERDRAFT_FEE = 0.015;
const isId = v => /^[a-f0-9]{24}$/.test(String(v || ''));
const clean = (v, n) => String(v || '').replace(/[<>]/g, '').trim().slice(0, n);

function view(l) {
  const base = { id: String(l._id), kind: l.kind, type: l.loanType, typeLabel: (L.TYPES[l.loanType] || L.TYPES.personal).label, status: l.status, principal: money(l.principalCents), requested: money(l.requestedCents || l.principalCents), apr: l.aprPercent, termMonths: l.termMonths, monthly: money(l.monthlyCents), outstanding: money(l.outstandingCents), paid: money(l.paidCents), total: money(l.totalCents), purpose: l.purpose, reviewNote: l.reviewNote || '', createdAt: l.createdAt, disbursedAt: l.disbursedAt, offerExpiresAt: l.offerExpiresAt, autopay: !!l.autopay, lateFees: money(l.lateFeesCents || 0), guarantorStatus: l.guarantorStatus || 'none', guarantorEmail: l.guarantorEmail || '' };
  if (l.status === 'active' && l.kind === 'loan' && l.monthlyCents) {
    const d = L.dueState(l); base.nextDueAt = d.due; base.overdue = d.overdue; base.daysLate = d.daysLate;
    const p = L.payoff(l); base.payoff = money(p.amountCents); base.interestSaved = money(p.savedCents); base.holiday = (l.holiday && l.holiday.status) || 'none'; base.holidaysTaken = l.holidaysTaken || 0; base.paidCount = L.installmentsPaid(l.paidCents, l.monthlyCents); base.topUpMin = money(p.amountCents + 5000);
  }
  return base;
}
const fail = ledger.fail;

async function quote(req, res) {
  const amount = cents(req.query.amount), n = Number(req.query.months), type = L.TYPES[req.query.type] ? req.query.type : 'personal';
  if (!amount || !(n >= 3 && n <= 60)) return res.status(400).json({ error: 'Choose an amount and a term from 3 to 60 months.' });
  const apr = L.aprFor(type), m = L.monthlyPayment(amount, apr, n);
  res.json({ apr, type, monthly: money(m), total: money(m * n), interest: money(m * n - amount) });
}
async function listMine(req, res) {
  const uid = req.session.user.id;
  const [loans, user, asGuarantor] = await Promise.all([
    Loan.find({ userId: uid }).sort({ createdAt: -1 }).limit(30).lean(),
    User.findById(uid).select('overdraftLimitCents kycStatus').lean(),
    Loan.find({ guarantorUserId: uid, guarantorStatus: 'pending', status: 'pending' }).populate('userId', 'name').lean()
  ]);
  const used = loans.filter(l => l.kind === 'overdraft' && l.status === 'active').reduce((s, l) => s + l.outstandingCents, 0);
  const docCounts = await LoanDocument.aggregate([{ $match: { userId: user._id } }, { $group: { _id: '$loanId', n: { $sum: 1 } } }]).catch(() => []);
  res.json({
    loans: loans.filter(l => l.kind === 'loan').map(l => ({ ...view(l), documents: (docCounts.find(d => String(d._id) === String(l._id)) || {}).n || 0 })),
    overdraftLoans: loans.filter(l => l.kind === 'overdraft').map(view),
    guaranteeRequests: asGuarantor.map(l => ({ id: String(l._id), borrower: l.userId?.name || 'A customer', amount: money(l.requestedCents || l.principalCents), termMonths: l.termMonths, purpose: l.purpose })),
    apr: L.aprFor('personal'), types: Object.entries(L.TYPES).map(([k, v]) => ({ key: k, label: v.label, apr: L.aprFor(k) })), maxAmount: money(LOAN_MAX()),
    overdraft: { limit: money(user.overdraftLimitCents || 0), used: money(used), available: money(Math.max(0, (user.overdraftLimitCents || 0) - used)), feePercent: OVERDRAFT_FEE * 100 },
    kycRequired: kycOn() && user.kycStatus !== 'approved'
  });
}
async function inputsFor(uid, a, amount, monthly, guarantorAccepted, documents) {
  const [user, checking, loans, holds] = await Promise.all([
    User.findById(uid).select('createdAt kycStatus').lean(),
    Account.findOne({ userId: uid, accountType: 'checking' }).select('balanceCents').lean(),
    Loan.find({ userId: uid, kind: 'loan', status: { $in: ['paid', 'active'] } }).select('status lateFeeCount').lean(),
    TransferHold.countDocuments({ userId: uid, createdAt: { $gte: new Date(Date.now() - 90 * 86400000) } })
  ]);
  return { ...a, amountCents: amount, monthlyPaymentCents: monthly, kycApproved: user.kycStatus === 'approved', accountAgeDays: Math.floor((Date.now() - new Date(user.createdAt)) / 86400000), balanceCents: checking?.balanceCents || 0, paidLoans: loans.filter(x => x.status === 'paid' && !x.lateFeeCount).length, lateLoans: loans.filter(x => x.lateFeeCount).length, holds90: holds, guarantorAccepted, documents };
}
async function apply(req, res) {
  const uid = req.session.user.id, b = req.body || {};
  const amount = cents(b.amount), n = Number(b.termMonths), type = L.TYPES[b.loanType] ? b.loanType : 'personal';
  const purpose = clean(b.purpose, 120);
  if (!amount || amount < 10000 || amount > LOAN_MAX()) return res.status(400).json({ error: 'Loans are from $100 to $' + fmtMoney(LOAN_MAX()) + '.' });
  if (!Number.isInteger(n) || n < 3 || n > 60) return res.status(400).json({ error: 'Choose a term from 3 to 60 months.' });
  if (purpose.length < 3) return res.status(400).json({ error: 'Tell us what the loan is for.' });
  const emp = ['employed', 'self_employed', 'student', 'retired', 'unemployed'].includes(b.employmentStatus) ? b.employmentStatus : '';
  const income = cents(b.monthlyIncome), expenses = b.monthlyExpenses === '' || b.monthlyExpenses === undefined ? 0 : cents(b.monthlyExpenses);
  if (!emp) return res.status(400).json({ error: 'Tell us your employment status.' });
  if (!income) return res.status(400).json({ error: 'Enter your monthly income before tax.' });
  if (expenses === null) return res.status(400).json({ error: 'Enter your monthly expenses, or 0.' });
  const deps = Math.max(0, Math.min(20, parseInt(b.dependants, 10) || 0)), housing = ['own', 'rent', 'family'].includes(b.housing) ? b.housing : '';
  if (b.consent !== true && b.consent !== 'true') return res.status(400).json({ error: 'Please confirm that your information is true.' });
  const user = await User.findById(uid).select('kycStatus email');
  if (kycOn() && user.kycStatus !== 'approved') return res.status(403).json({ error: 'Verify your identity in Security before applying for a loan.' });
  if (await Loan.countDocuments({ userId: uid, kind: 'loan', status: { $in: ['pending', 'offered', 'active'] } })) return res.status(400).json({ error: 'You already have a loan that is pending, offered or being repaid.' });
  let guarantor = null; const gEmail = clean(b.guarantorEmail, 120).toLowerCase();
  if (gEmail) {
    guarantor = await User.findOne({ email: gEmail, role: 'customer', verified: true }).select('name email').lean();
    if (!guarantor) return res.status(400).json({ error: 'The guarantor must be a Harborline customer. Check their email, or leave it empty.' });
    if (String(guarantor._id) === String(uid)) return res.status(400).json({ error: 'You cannot guarantee your own loan.' });
  }
  const apr = L.aprFor(type), monthly = L.monthlyPayment(amount, apr, n);
  const a = { employmentStatus: emp, monthlyIncomeCents: income, monthlyExpensesCents: expenses };
  const assessment = L.assess(await inputsFor(uid, a, amount, monthly, false, 0));
  const loan = await Loan.create({ userId: uid, kind: 'loan', loanType: type, principalCents: amount, requestedCents: amount, aprPercent: apr, termMonths: n, monthlyCents: monthly, totalCents: monthly * n, outstandingCents: monthly * n, purpose, application: { ...a, employer: clean(b.employer, 80), jobTitle: clean(b.jobTitle, 80), dependants: deps, housing }, guarantorUserId: guarantor?._id, guarantorEmail: guarantor?.email, guarantorStatus: guarantor ? 'pending' : 'none', assessment });
  await notify(uid, 'Loan application received', 'We are reviewing your $' + fmtMoney(amount) + ' loan application. You can follow it on the Loans page.');
  if (guarantor) await notify(guarantor._id, 'Guarantor request', 'A customer asked you to guarantee a $' + fmtMoney(amount) + ' loan. Open Loans to answer.');
  res.status(201).json({ message: 'Application sent. You can add documents while we review it.', loan: view(loan) });
}
async function cancel(req, res) {
  const l = await Loan.findOneAndUpdate({ _id: String(req.params.id), userId: req.session.user.id, kind: 'loan', status: { $in: ['pending', 'offered'] } }, { status: 'withdrawn' }, { new: true });
  if (!l) return res.status(404).json({ error: 'Nothing to cancel.' });
  res.json({ message: 'Application cancelled.' });
}
async function guarantorRespond(req, res) {
  const accept = req.body.accept === true || req.body.accept === 'true';
  const l = await Loan.findOneAndUpdate({ _id: String(req.params.id), guarantorUserId: req.session.user.id, guarantorStatus: 'pending', status: 'pending' }, { guarantorStatus: accept ? 'accepted' : 'declined' }, { new: true });
  if (!l) return res.status(404).json({ error: 'Request not found.' });
  await notify(l.userId, accept ? 'Guarantor agreed' : 'Guarantor declined', accept ? 'Your guarantor agreed to back your loan.' : 'Your guarantor declined. You can still wait for our decision.');
  res.json({ message: accept ? 'Thank you. You are now this loan\'s guarantor.' : 'Declined.' });
}

/* ---- documents ---- */
const SIG = { 'application/pdf': b => b.slice(0, 4).toString() === '%PDF', 'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8, 'image/png': b => b.slice(1, 4).toString() === 'PNG' };
async function uploadDoc(req, res) {
  const loan = await Loan.findOne({ _id: String(req.params.id), userId: req.session.user.id, kind: 'loan', status: { $in: ['pending', 'offered'] } }).select('_id').lean();
  if (!loan) return res.status(404).json({ error: 'Loan not found, or it can no longer take documents.' });
  const mime = String(req.body.mime || ''), raw = String(req.body.data || '');
  if (!SIG[mime] || !/^[A-Za-z0-9+/=]+$/.test(raw)) return res.status(400).json({ error: 'Upload a PDF, JPG or PNG.' });
  const buf = Buffer.from(raw, 'base64');
  if (buf.length > 2 * 1024 * 1024) return res.status(400).json({ error: 'Each file must be under 2 MB.' });
  if (buf.length < 100 || !SIG[mime](buf)) return res.status(400).json({ error: 'That file does not look like a real ' + mime.split('/')[1].toUpperCase() + '.' });
  if (await LoanDocument.countDocuments({ loanId: loan._id }) >= 3) return res.status(400).json({ error: 'You can add up to 3 documents.' });
  await LoanDocument.create({ loanId: loan._id, userId: req.session.user.id, name: clean(req.body.name, 80) || 'Document', mime, size: buf.length, data: buf });
  res.status(201).json({ message: 'Document added.' });
}
async function listDocs(req, res) {
  const loan = await Loan.findOne({ _id: String(req.params.id), userId: req.session.user.id }).select('_id').lean();
  if (!loan) return res.status(404).json({ error: 'Loan not found.' });
  const docs = await LoanDocument.find({ loanId: loan._id }).select('name mime size createdAt').lean();
  res.json({ documents: docs.map(d => ({ id: String(d._id), name: d.name, mime: d.mime, size: d.size, createdAt: d.createdAt })) });
}
function sendDoc(res, d) { res.set({ 'Content-Type': d.mime, 'Content-Disposition': 'inline; filename="' + String(d.name).replace(/[^\w.\- ]/g, '_') + '"', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" }).send(d.data); }
async function myDoc(req, res) {
  const d = isId(req.params.docId) && await LoanDocument.findOne({ _id: req.params.docId, loanId: String(req.params.id), userId: req.session.user.id });
  if (!d) return res.status(404).json({ error: 'Document not found.' }); sendDoc(res, d);
}
async function adminDoc(req, res) {
  const d = isId(req.params.docId) && await LoanDocument.findOne({ _id: req.params.docId, loanId: String(req.params.id) });
  if (!d) return res.status(404).json({ error: 'Document not found.' });
  await recordAdminAction(req, 'view_loan_document', String(d.loanId), { name: d.name }); sendDoc(res, d);
}

/* ---- offer, agreement, schedule, repayment ---- */
async function accept(req, res) {
  const uid = req.session.user.id;
  if (req.body.agree !== true && req.body.agree !== 'true') return res.status(400).json({ error: 'Please tick the box to accept the agreement.' });
  const loan = await Loan.findOne({ _id: String(req.params.id), userId: uid, kind: 'loan', status: 'offered' });
  if (!loan) return res.status(404).json({ error: 'This offer is no longer available.' });
  if (loan.offerExpiresAt && loan.offerExpiresAt < new Date()) { loan.status = 'declined'; loan.reviewNote = 'Offer expired'; await loan.save(); return res.status(400).json({ error: 'This offer has expired.' }); }
  const checking = await Account.findOne({ userId: uid, accountType: 'checking', status: 'active' }).select('_id').lean();
  if (!checking) return res.status(400).json({ error: 'You need an active checking account to receive the loan.' });
  const claimed = await Loan.findOneAndUpdate({ _id: loan._id, status: 'offered' }, { status: 'active', agreementAcceptedAt: new Date(), disbursedAt: new Date(), accountId: checking._id }, { new: true });
  if (!claimed) return res.status(400).json({ error: 'This offer was already used.' });
  try {
    await ledger.tx(async s => {
      await ledger.credit(s, checking._id, claimed.principalCents, { kind: 'loan_disbursement', description: 'Loan from Harborline', counterpartyName: 'Harborline lending' });
      if (claimed.topUpOfLoanId) {
        const old = await Loan.findOne({ _id: claimed.topUpOfLoanId, userId: uid, kind: 'loan', status: 'active' }).session(s);
        if (!old) throw fail(400, 'The loan you wanted to top up is no longer active.');
        const pay = L.payoff(old).amountCents;
        if (pay >= claimed.principalCents) throw fail(400, 'This top-up no longer covers your old loan.');
        await ledger.debit(s, checking._id, pay, { kind: 'loan_repayment', description: 'Old loan settled by top-up', insufficient: 'Insufficient funds to settle the old loan.' });
        old.paidCents += pay; old.outstandingCents = 0; old.status = 'paid'; await old.save({ session: s });
      }
    });
  }
  catch (e) { await Loan.updateOne({ _id: claimed._id }, { status: 'offered', agreementAcceptedAt: null, disbursedAt: null }); throw e; }
  await notify(uid, 'Loan paid out', '$' + fmtMoney(claimed.principalCents) + ' was added to your checking account. First payment of $' + fmtMoney(claimed.monthlyCents) + ' is due in one month.');
  res.json({ message: 'Loan accepted. $' + fmtMoney(claimed.principalCents) + ' is in your checking account.', loan: view(claimed) });
}
async function declineOffer(req, res) {
  const l = await Loan.findOneAndUpdate({ _id: String(req.params.id), userId: req.session.user.id, kind: 'loan', status: 'offered' }, { status: 'declined', reviewNote: 'Offer declined by you' }, { new: true });
  if (!l) return res.status(404).json({ error: 'Offer not found.' });
  res.json({ message: 'Offer declined.' });
}
async function mine(req) { return Loan.findOne({ _id: String(req.params.id), userId: req.session.user.id, kind: 'loan' }); }
async function scheduleOf(req, res) {
  const l = await mine(req); if (!l || !['offered', 'active', 'paid'].includes(l.status)) return res.status(404).json({ error: 'Loan not found.' });
  const start = l.disbursedAt || new Date();
  const rows = L.schedule(l.principalCents, l.aprPercent, l.termMonths, start, l.status === 'paid' ? l.termMonths : L.installmentsPaid(l.paidCents, l.monthlyCents));
  res.json({ projected: !l.disbursedAt, rows: rows.map(r => ({ n: r.n, due: r.dueDate, payment: money(r.paymentCents), interest: money(r.interestCents), principal: money(r.principalCents), balance: money(r.balanceCents), status: r.status })) });
}
async function repay(req, res) {
  const uid = req.session.user.id;
  const loan = await Loan.findOne({ _id: String(req.params.id), userId: uid, status: 'active' });
  if (!loan) return res.status(404).json({ error: 'Loan not found.' });
  let amount;
  if (req.body.payoff === true || req.body.payoff === 'true') { if (loan.kind !== 'loan') return res.status(400).json({ error: 'Not available for this item.' }); amount = L.payoff(loan).amountCents; }
  else { amount = cents(req.body.amount); if (!amount) return res.status(400).json({ error: 'Enter an amount.' }); amount = Math.min(amount, loan.outstandingCents); }
  const full = req.body.payoff === true || req.body.payoff === 'true';
  const checking = await Account.findOne({ userId: uid, accountType: 'checking' }).select('_id').lean();
  const result = await ledger.tx(async s => {
    const l = await Loan.findOne({ _id: loan._id, status: 'active' }).session(s);
    if (!l || l.outstandingCents < amount) throw fail(400, 'This loan was already paid.');
    await ledger.debit(s, checking._id, amount, { kind: 'loan_repayment', description: l.kind === 'overdraft' ? 'Overdraft repayment' : full ? 'Loan paid off early' : 'Loan repayment', insufficient: 'Insufficient funds for this payment.' });
    l.paidCents += amount; l.outstandingCents = full ? 0 : l.outstandingCents - amount;
    if (l.outstandingCents <= 0) { l.outstandingCents = 0; l.status = 'paid'; }
    await l.save({ session: s }); return l;
  });
  await notify(uid, result.status === 'paid' ? 'Loan fully repaid' : 'Repayment received', '$' + fmtMoney(amount) + ' was applied to your ' + (loan.kind === 'overdraft' ? 'overdraft' : 'loan') + '.');
  res.json({ message: result.status === 'paid' ? 'Paid in full. Thank you.' : 'Payment of $' + fmtMoney(amount) + ' received.', loan: view(result) });
}
async function setAutopay(req, res) {
  const on = req.body.enabled === true || req.body.enabled === 'true';
  const l = await Loan.findOneAndUpdate({ _id: String(req.params.id), userId: req.session.user.id, kind: 'loan', status: 'active' }, { autopay: on, lastAutopayIdx: -1 }, { new: true });
  if (!l) return res.status(404).json({ error: 'Loan not found.' });
  res.json({ message: on ? 'Automatic payments are on. We take each instalment from your checking account on its due date.' : 'Automatic payments are off.' });
}
async function agreementPdf(req, res) {
  const l = await mine(req); if (!l || !['offered', 'active', 'paid'].includes(l.status)) return res.status(404).json({ error: 'Loan not found.' });
  const u = await User.findById(l.userId).select('name email').lean();
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="harborline-loan-agreement.pdf"' });
  const doc = new PDFDocument({ size: 'A4', margin: 50 }); doc.pipe(res);
  doc.rect(0, 0, 595, 80).fill('#081827'); doc.fillColor('#fff').fontSize(22).font('Helvetica-Bold').text('Harborline', 50, 28);
  doc.fillColor('#081827').fontSize(16).text('Loan agreement', 50, 110);
  doc.font('Helvetica').fontSize(10).fillColor('#64748B').text('Reference ' + String(l._id).slice(-8).toUpperCase() + ' · Borrower: ' + (u?.name || '') + ' (' + (u?.email || '') + ')', 50, 134);
  doc.fillColor('#081827').fontSize(11); let y = 165;
  L.agreementText(l).forEach(p => { doc.text(p, 50, y, { width: 495 }); y = doc.y + 10; });
  doc.moveDown(1).fontSize(10).fillColor('#64748B').text(l.agreementAcceptedAt ? 'Accepted electronically on ' + new Date(l.agreementAcceptedAt).toISOString().slice(0, 10) + '.' : 'Not yet accepted. This is a preview of the offer.');
  doc.end();
}
async function agreement(req, res) {
  const l = await mine(req); if (!l || !['offered', 'active', 'paid'].includes(l.status)) return res.status(404).json({ error: 'Loan not found.' });
  res.json({ text: L.agreementText(l), accepted: l.agreementAcceptedAt || null });
}

/* ---- admin ---- */
function adminRow(l) {
  const v = view(l);
  return { ...v, userId: String(l.userId?._id || ''), name: l.userId?.name || '—', email: l.userId?.email || '—', kyc: l.userId?.kycStatus || 'none', assessment: l.assessment || null };
}
async function adminList(req, res) {
  const status = ['pending', 'offered', 'active', 'paid', 'declined', 'withdrawn'].includes(req.query.status) ? req.query.status : 'pending';
  const items = await Loan.find({ status, kind: 'loan' }).sort({ createdAt: -1 }).limit(100).populate('userId', 'name email kycStatus').lean();
  res.json({ items: items.map(adminRow) });
}
async function adminStats(req, res) {
  const rows = await Loan.aggregate([{ $match: { kind: 'loan' } }, { $group: { _id: '$status', n: { $sum: 1 }, principal: { $sum: '$principalCents' }, outstanding: { $sum: '$outstandingCents' } } }]);
  const active = await Loan.find({ kind: 'loan', status: 'active', disbursedAt: { $ne: null } }).select('disbursedAt termMonths paidCents monthlyCents outstandingCents').lean();
  const overdue = active.filter(l => L.dueState(l).overdue);
  const by = s => rows.find(r => r._id === s) || { n: 0, principal: 0, outstanding: 0 };
  res.json({ pending: by('pending').n, offered: by('offered').n, active: by('active').n, paid: by('paid').n, declined: by('declined').n, lent: money(by('active').principal + by('paid').principal), outstanding: money(by('active').outstanding), overdue: overdue.length, overdueAmount: money(overdue.reduce((s, l) => s + l.outstandingCents, 0)) });
}
async function adminDetail(req, res) {
  const l = isId(req.params.id) && await Loan.findOne({ _id: req.params.id, kind: 'loan' }).populate('userId', 'name email kycStatus createdAt').populate('guarantorUserId', 'name email').lean();
  if (!l) return res.status(404).json({ error: 'Loan not found.' });
  const [docs, history] = await Promise.all([LoanDocument.find({ loanId: l._id }).select('name mime size').lean(), Loan.find({ userId: l.userId._id, kind: 'loan', _id: { $ne: l._id } }).select('status principalCents lateFeeCount createdAt').lean()]);
  const a = l.application || {};
  res.json({ ...adminRow(l), memberSince: l.userId.createdAt, application: { employmentStatus: a.employmentStatus, employer: a.employer || '', jobTitle: a.jobTitle || '', monthlyIncome: money(a.monthlyIncomeCents || 0), monthlyExpenses: money(a.monthlyExpensesCents || 0), dependants: a.dependants || 0, housing: a.housing || '' }, guarantor: l.guarantorUserId ? { name: l.guarantorUserId.name, email: l.guarantorUserId.email, status: l.guarantorStatus } : null, documents: docs.map(d => ({ id: String(d._id), name: d.name, mime: d.mime, size: d.size })), history: history.map(h => ({ status: h.status, amount: money(h.principalCents), late: h.lateFeeCount || 0, at: h.createdAt })) });
}
async function adminDecide(req, res) {
  const decision = req.body.decision;
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Choose approve or reject.' });
  const cur = isId(req.params.id) && await Loan.findOne({ _id: req.params.id, kind: 'loan', status: 'pending' });
  if (!cur) return res.status(404).json({ error: 'Already decided or not found.' });
  if (decision === 'reject') {
    cur.status = 'declined'; cur.reviewNote = req.auditReason; await cur.save();
    await notify(cur.userId, 'Loan application update', 'We could not approve your loan: ' + req.auditReason);
    await recordAdminAction(req, 'loan_decision', String(cur._id), { decision, amount: money(cur.principalCents) });
    return res.json({ message: 'Loan declined.' });
  }
  let amount = cur.requestedCents || cur.principalCents;
  if (req.body.approvedAmount !== undefined && req.body.approvedAmount !== '') { const a = cents(req.body.approvedAmount); if (!a || a < 10000 || a > amount) return res.status(400).json({ error: 'The approved amount must be between $100 and the amount requested.' }); amount = a; }
  const m = L.monthlyPayment(amount, cur.aprPercent, cur.termMonths);
  cur.principalCents = amount; cur.monthlyCents = m; cur.totalCents = m * cur.termMonths; cur.outstandingCents = m * cur.termMonths;
  cur.status = 'offered'; cur.reviewNote = req.auditReason; cur.offerExpiresAt = new Date(Date.now() + 7 * 86400000); await cur.save();
  await notify(cur.userId, 'Your loan offer is ready', 'We approved $' + fmtMoney(amount) + (amount < (cur.requestedCents || amount) ? ' (less than you asked for)' : '') + '. Review the agreement and accept within 7 days to receive the money.');
  await recordAdminAction(req, 'loan_decision', String(cur._id), { decision, amount: money(amount) });
  res.json({ message: 'Offer sent to the customer. The money is paid out when they accept.' });
}
module.exports = { quote, listMine, apply, cancel, guarantorRespond, uploadDoc, listDocs, myDoc, adminDoc, accept, declineOffer, scheduleOf, repay, setAutopay, agreementPdf, agreement, adminList, adminStats, adminDetail, adminDecide, view , inputsFor, view, isId, clean, LOAN_MAX, kycOn };
