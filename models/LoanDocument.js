const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  loanId: { type: mongoose.Schema.Types.ObjectId, ref: 'Loan', required: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, maxlength: 80 },
  mime: { type: String, enum: ['application/pdf', 'image/jpeg', 'image/png'] },
  size: Number,
  data: Buffer
}, { timestamps: true });
module.exports = mongoose.model('LoanDocument', schema);
