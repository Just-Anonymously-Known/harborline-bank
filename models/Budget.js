const mongoose = require('mongoose');
const budgetSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  category: { type: String, enum: ['Food & drink', 'Home & bills', 'Shopping', 'Transport', 'Health', 'Other'], required: true },
  limitCents: { type: Number, required: true, min: 100, max: 1000000000 }
}, { timestamps: true });
budgetSchema.index({ userId: 1, category: 1 }, { unique: true });
module.exports = mongoose.model('Budget', budgetSchema);
