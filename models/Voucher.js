const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  code: { type: String, required: true, unique: true },
  amountCents: { type: Number, required: true },
  issuerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  recipientEmail: { type: String, lowercase: true, maxlength: 254 },
  message: { type: String, maxlength: 200 },
  status: { type: String, enum: ['active', 'redeemed'], default: 'active', index: true },
  redeemedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  redeemedAt: Date
}, { timestamps: true });
module.exports = mongoose.model('Voucher', schema);
