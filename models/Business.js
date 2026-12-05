const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  name: { type: String, required: true, maxlength: 80 },
  regNumber: { type: String, maxlength: 40, default: '' },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', required: true },
  members: { type: [{ userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, email: String, name: String, role: { type: String, enum: ['admin', 'accountant', 'viewer'], default: 'viewer' } }], default: [] },
  invoiceSeq: { type: Number, default: 0 }
}, { timestamps: true });
schema.index({ 'members.userId': 1 });
module.exports = mongoose.model('Business', schema);
