const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', required: true },
  slug: { type: String, required: true, unique: true },
  title: { type: String, required: true, maxlength: 80 },
  amountCents: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ['active', 'disabled'], default: 'active' },
  uses: { type: Number, default: 0 },
  receivedCents: { type: Number, default: 0 },
  invoice: { type: Boolean, default: false },
  singleUse: { type: Boolean, default: false }
}, { timestamps: true });
module.exports = mongoose.model('PaymentLink', schema);
