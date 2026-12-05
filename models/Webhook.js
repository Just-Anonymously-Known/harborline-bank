const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  url: { type: String, required: true, maxlength: 300 },
  secret: { type: String, required: true },
  events: [{ type: String }],
  active: { type: Boolean, default: true },
  failures: { type: Number, default: 0 },
  log: [{ event: String, status: Number, ok: Boolean, ms: Number, at: { type: Date, default: Date.now } }]
}, { timestamps: true });
module.exports = mongoose.model('Webhook', schema);
