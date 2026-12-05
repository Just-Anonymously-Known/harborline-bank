const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name: { type: String, required: true, maxlength: 40 },
  prefix: { type: String, required: true },
  hash: { type: String, required: true, unique: true },
  lastUsedAt: Date,
  revokedAt: Date
}, { timestamps: true });
module.exports = mongoose.model('ApiKey', schema);
