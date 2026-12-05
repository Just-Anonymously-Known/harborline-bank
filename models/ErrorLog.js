const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  message: { type: String, maxlength: 500 },
  stack: { type: String, maxlength: 2000 },
  method: String, path: { type: String, maxlength: 200 }, status: Number,
  userId: { type: mongoose.Schema.Types.ObjectId },
  createdAt: { type: Date, default: Date.now, expires: 30 * 86400, index: true }
});
module.exports = mongoose.model('ErrorLog', schema);
