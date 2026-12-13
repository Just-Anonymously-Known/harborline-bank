const mongoose = require('mongoose');

const virtualCardSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  label: { type: String, required: true, maxlength: 40 },
  last4: { type: String, required: true },
  limitCents: { type: Number, required: true, min: 100 },
  spentCents: { type: Number, default: 0, min: 0 },
  oneTime: { type: Boolean, default: false },
  used: { type: Boolean, default: false },
  status: { type: String, enum: ['active', 'frozen', 'closed'], default: 'active' }
}, { timestamps: true });

module.exports = mongoose.model('VirtualCard', virtualCardSchema);
