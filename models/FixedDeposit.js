const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', required: true },
  principalCents: { type: Number, required: true },
  termMonths: { type: Number, required: true },
  aprPercent: { type: Number, required: true },
  interestCents: { type: Number, required: true },
  maturesAt: { type: Date, required: true, index: true },
  status: { type: String, enum: ['active', 'matured', 'broken'], default: 'active', index: true }
}, { timestamps: true });
module.exports = mongoose.model('FixedDeposit', schema);
