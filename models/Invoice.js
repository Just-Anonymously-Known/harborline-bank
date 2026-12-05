const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  number: { type: String, required: true },
  description: { type: String, required: true, maxlength: 160 },
  amountCents: { type: Number, required: true },
  customerEmail: { type: String, lowercase: true, maxlength: 254 },
  dueDate: Date,
  slug: { type: String, required: true, index: true },
  status: { type: String, enum: ['unpaid', 'paid', 'void'], default: 'unpaid' },
  paidAt: Date,
  createdBy: { type: String }
}, { timestamps: true });
module.exports = mongoose.model('Invoice', schema);
