const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  action: { type: String, enum: ['fund', 'delete_customer'], required: true },
  summary: { type: String, maxlength: 200 },
  payload: { type: mongoose.Schema.Types.Mixed },
  reason: { type: String, maxlength: 240 },
  requestedBy: { type: String, required: true },
  requestedByEmail: { type: String },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'failed'], default: 'pending', index: true },
  decidedByEmail: { type: String },
  decidedAt: Date,
  decisionNote: { type: String, maxlength: 240 },
  result: { type: String, maxlength: 300 }
}, { timestamps: true });
module.exports = mongoose.model('AdminApproval', schema);
