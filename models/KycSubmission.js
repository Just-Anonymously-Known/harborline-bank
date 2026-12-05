const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  idType: { type: String, enum: ['passport', 'national_id', 'drivers_license', 'voters_card'], required: true },
  idLast4: { type: String, maxlength: 8 },
  image: { type: String, select: false },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true },
  reviewNote: { type: String, maxlength: 240 },
  reviewedBy: { type: String },
  reviewedAt: Date
}, { timestamps: true });
module.exports = mongoose.model('KycSubmission', schema);
