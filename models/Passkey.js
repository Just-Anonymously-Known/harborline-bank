const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  credentialId: { type: String, required: true, unique: true },
  publicKeyPem: { type: String, required: true },
  alg: { type: Number, required: true },
  counter: { type: Number, default: 0 },
  label: { type: String, default: 'This device', maxlength: 60 },
  lastUsedAt: Date
}, { timestamps: true });

module.exports = mongoose.model('Passkey', schema);
