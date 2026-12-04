const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  email: { type: String, lowercase: true, maxlength: 254, index: true },
  ip: { type: String, maxlength: 64, index: true },
  success: { type: Boolean, default: false },
  reason: { type: String, maxlength: 40 },
  userAgent: { type: String, maxlength: 200 },
  createdAt: { type: Date, default: Date.now, expires: 30 * 86400 }
});
module.exports = mongoose.model('LoginAttempt', schema);
