const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  kind: { type: String, enum: ['loan', 'overdraft'], default: 'loan' },
  loanType: { type: String, enum: ['personal', 'business', 'education', 'emergency', 'home'], default: 'personal' },
  principalCents: { type: Number, required: true },
  requestedCents: { type: Number },
  aprPercent: { type: Number, default: 0 },
  termMonths: { type: Number, default: 0 },
  monthlyCents: { type: Number, default: 0 },
  totalCents: { type: Number, default: 0 },
  outstandingCents: { type: Number, default: 0 },
  paidCents: { type: Number, default: 0 },
  purpose: { type: String, maxlength: 120 },
  status: { type: String, enum: ['pending', 'offered', 'active', 'paid', 'declined', 'withdrawn'], default: 'pending', index: true },
  reviewNote: { type: String, maxlength: 240 },
  disbursedAt: Date,
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'Account' },
  application: {
    employmentStatus: { type: String, enum: ['employed', 'self_employed', 'student', 'retired', 'unemployed', ''], default: '' },
    employer: { type: String, maxlength: 80 },
    jobTitle: { type: String, maxlength: 80 },
    monthlyIncomeCents: { type: Number, default: 0 },
    monthlyExpensesCents: { type: Number, default: 0 },
    dependants: { type: Number, default: 0 },
    housing: { type: String, enum: ['own', 'rent', 'family', ''], default: '' }
  },
  guarantorUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  guarantorEmail: { type: String, maxlength: 120 },
  guarantorStatus: { type: String, enum: ['none', 'pending', 'accepted', 'declined'], default: 'none' },
  assessment: { score: Number, recommendation: String, ratio: Number, reasons: [String] },
  offerExpiresAt: Date,
  agreementAcceptedAt: Date,
  autopay: { type: Boolean, default: false },
  lastAutopayIdx: { type: Number, default: -1 },
  lateFeesCents: { type: Number, default: 0 },
  lateFeeCount: { type: Number, default: 0 },
  lastLateFeeIdx: { type: Number, default: -1 },
  remindedIdx: { type: Number, default: -1 },
  topUpOfLoanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Loan' },
  holidaysTaken: { type: Number, default: 0 },
  holiday: { status: { type: String, enum: ['none', 'pending', 'approved', 'rejected'], default: 'none' }, reason: { type: String, maxlength: 200 }, requestedAt: Date, decidedAt: Date, note: { type: String, maxlength: 200 } },
  collection: { status: { type: String, enum: ['none', 'following_up', 'promised', 'resolved'], default: 'none' }, promiseAt: Date, lastChaseAt: Date, notes: [{ at: Date, by: String, text: { type: String, maxlength: 300 } }] }
}, { timestamps: true });
schema.index({ userId: 1, status: 1 });
schema.index({ status: 1, kind: 1, createdAt: -1 });
schema.index({ guarantorUserId: 1, guarantorStatus: 1 });
module.exports = mongoose.model('Loan', schema);
