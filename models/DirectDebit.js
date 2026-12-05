const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  payerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  payeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  payeeAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', required: true },
  payeeAccountNumber: { type: String, required: true },
  payeeName: { type: String, maxlength: 80 },
  payerName: { type: String, maxlength: 80 },
  label: { type: String, maxlength: 60 },
  maxAmountCents: { type: Number, required: true },
  frequency: { type: String, enum: ['weekly', 'monthly'], default: 'monthly' },
  status: { type: String, enum: ['active', 'canceled'], default: 'active', index: true },
  lastCollectedAt: Date,
  collections: { type: [{ amountCents: Number, at: Date, ok: Boolean }], default: [] }
}, { timestamps: true });
module.exports = mongoose.model('DirectDebit', schema);
