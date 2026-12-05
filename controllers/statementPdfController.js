const PDFDocument = require('pdfkit');
const Account = require('../models/Account');
const User = require('../models/User');
const LedgerEntry = require('../models/LedgerEntry');
const { fmtMoney } = require('../utils/finance');

const CREDIT = new Set(['funding', 'transfer_in', 'goal_withdrawal', 'international_refund', 'loan_disbursement', 'deposit_return', 'fx_convert_in', 'voucher_redeem']);
const KIND = { loan_disbursement: 'Loan', loan_repayment: 'Loan repayment', deposit_lock: 'Fixed deposit', deposit_return: 'Fixed deposit', fx_convert_out: 'Currency', fx_convert_in: 'Currency', voucher_purchase: 'Voucher', voucher_redeem: 'Voucher', funding: 'Deposit', transfer_in: 'Transfer in', transfer_out: 'Transfer out', goal_contribution: 'Savings', goal_withdrawal: 'Savings', card_purchase: 'Card', card_payment: 'Card payment', international_out: 'International', international_refund: 'Refund', bill_payment: 'Bill payment' };

function range(query) {
  const end = query.end ? new Date(query.end + 'T23:59:59.999Z') : new Date();
  const start = query.start ? new Date(query.start + 'T00:00:00.000Z') : new Date(end.getTime() - 30 * 86400000);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end || end - start > 366 * 86400000) return null;
  return { start, end };
}

async function downloadPdf(req, res) {
  const r = range(req.query);
  if (!r) return res.status(400).json({ error: 'Choose a valid statement period of no more than 12 months.' });
  const account = await Account.findOne({ _id: req.query.accountId, userId: req.session.user.id }).lean();
  if (!account) return res.status(404).json({ error: 'Account not found.' });
  const [owner, entries] = await Promise.all([
    User.findById(req.session.user.id).select('name email').lean(),
    LedgerEntry.find({ accountId: account._id, createdAt: { $gte: r.start, $lte: r.end } }).sort({ createdAt: 1 }).limit(3000).lean()
  ]);
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="harborline-statement.pdf"' });
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true });
  doc.pipe(res);
  const navy = '#081827', muted = '#64748B', line = '#D9E2EC', green = '#15803D', red = '#B43D3D';
  const d = x => new Date(x).toISOString().slice(0, 10);
  doc.rect(0, 0, 595, 90).fill(navy);
  doc.fillColor('#fff').fontSize(22).font('Helvetica-Bold').text('Harborline', 40, 30);
  doc.fontSize(10).font('Helvetica').fillColor('#9FC7EE').text('ACCOUNT STATEMENT', 40, 58);
  doc.fillColor(navy).fontSize(11).font('Helvetica-Bold').text(owner?.name || 'Customer', 40, 110);
  doc.font('Helvetica').fillColor(muted).fontSize(10)
    .text(`${account.accountType === 'savings' ? 'Savings' : 'Checking'} account · ${account.accountNumber}`, 40, 126)
    .text(`Period: ${d(r.start)} to ${d(r.end)}`, 40, 140);
  const totalIn = entries.filter(e => CREDIT.has(e.kind)).reduce((s, e) => s + e.amountCents, 0);
  const totalOut = entries.filter(e => !CREDIT.has(e.kind)).reduce((s, e) => s + e.amountCents, 0);
  doc.fillColor(navy).font('Helvetica-Bold').fontSize(10)
    .text(`Money in: $${fmtMoney(totalIn)}`, 330, 110, { width: 225, align: 'right' })
    .text(`Money out: $${fmtMoney(totalOut)}`, 330, 126, { width: 225, align: 'right' })
    .text(`Current balance: $${fmtMoney(account.balanceCents)}`, 330, 142, { width: 225, align: 'right' });
  let y = 175;
  const header = () => { doc.rect(40, y, 515, 20).fill('#EAF4FF'); doc.fillColor(navy).font('Helvetica-Bold').fontSize(9).text('Date', 46, y + 6).text('Description', 110, y + 6).text('Type', 330, y + 6).text('Amount', 400, y + 6, { width: 60, align: 'right' }).text('Balance', 475, y + 6, { width: 76, align: 'right' }); y += 24; };
  header();
  if (!entries.length) doc.fillColor(muted).font('Helvetica').fontSize(10).text('No transactions in this period.', 46, y + 4);
  for (const e of entries) {
    if (y > 770) { doc.addPage(); y = 50; header(); }
    const credit = CREDIT.has(e.kind);
    doc.font('Helvetica').fontSize(8.5).fillColor(navy).text(d(e.createdAt), 46, y, { width: 60 });
    doc.text(String(e.description || '').slice(0, 52), 110, y, { width: 215, height: 11, ellipsis: true });
    doc.fillColor(muted).text(KIND[e.kind] || e.kind, 330, y, { width: 68 });
    doc.fillColor(credit ? green : red).text((credit ? '+' : '-') + '$' + fmtMoney(e.amountCents), 400, y, { width: 60, align: 'right' });
    doc.fillColor(navy).text('$' + fmtMoney(e.balanceAfterCents), 475, y, { width: 76, align: 'right' });
    y += 17; doc.moveTo(40, y - 4).lineTo(555, y - 4).strokeColor(line).lineWidth(0.5).stroke();
  }
  const pages = doc.bufferedPageRange();
  for (let i = 0; i < pages.count; i++) { doc.switchToPage(i); doc.fillColor(muted).font('Helvetica').fontSize(8).text(`Harborline · Generated ${d(new Date())} · Page ${i + 1} of ${pages.count}`, 40, 815, { width: 515, align: 'center', lineBreak: false }); }
  doc.end();
}

module.exports = { downloadPdf };
