const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  currency: { type: String, required: true, uppercase: true, maxlength: 3 },
  balanceCents: { type: Number, default: 0, min: 0 }
}, { timestamps: true });
schema.index({ userId: 1, currency: 1 }, { unique: true });
module.exports = mongoose.model('Wallet', schema);
