const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  kind: { type: String, enum: ['loan', 'overdraft'], default: 'loan' },
  principalCents: { type: Number, required: true },
  aprPercent: { type: Number, default: 0 },
  termMonths: { type: Number, default: 0 },
  monthlyCents: { type: Number, default: 0 },
  totalCents: { type: Number, default: 0 },
  outstandingCents: { type: Number, default: 0 },
  paidCents: { type: Number, default: 0 },
  purpose: { type: String, maxlength: 120 },
  status: { type: String, enum: ['pending', 'active', 'paid', 'declined'], default: 'pending', index: true },
  reviewNote: { type: String, maxlength: 240 },
  disbursedAt: Date,
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'Account' }
}, { timestamps: true });
schema.index({ userId: 1, status: 1 });
schema.index({ status: 1, kind: 1, createdAt: -1 });
module.exports = mongoose.model('Loan', schema);
