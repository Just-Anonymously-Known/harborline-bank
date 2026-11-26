const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  requesterId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  payerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  amountCents: { type: Number, required: true, min: 1 },
  reason: { type: String, required: true, maxlength: 100 },
  status: { type: String, enum: ['pending', 'paid', 'declined', 'canceled'], default: 'pending', index: true },
  respondedAt: Date
}, { timestamps: true });

module.exports = mongoose.model('MoneyRequest', schema);
