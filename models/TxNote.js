const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  entryId: { type: mongoose.Schema.Types.ObjectId, ref: 'LedgerEntry', required: true },
  note: { type: String, maxlength: 300, default: '' },
  tags: [{ type: String, maxlength: 20 }]
}, { timestamps: true });
schema.index({ userId: 1, entryId: 1 }, { unique: true });
module.exports = mongoose.model('TxNote', schema);
