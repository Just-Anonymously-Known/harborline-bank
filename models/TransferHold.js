const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  fromAccountId: { type: String },
  recipientNumber: { type: String, required: true },
  amountCents: { type: Number, required: true },
  memo: { type: String, maxlength: 100 },
  category: { type: String, default: 'Transfer' },
  reason: { type: String, maxlength: 160 },
  status: { type: String, enum: ['pending', 'confirmed', 'canceled'], default: 'pending', index: true },
  expiresAt: { type: Date, required: true },
  confirmedAt: Date
}, { timestamps: true });
module.exports = mongoose.model('TransferHold', schema);
