const AdminApproval = require('../models/AdminApproval');
const User = require('../models/User');
const { recordAdminAction } = require('../services/auditService');
const adminController = require('./adminController');

async function list(req, res) {
  const status = ['pending', 'approved', 'rejected', 'failed'].includes(req.query.status) ? req.query.status : 'pending';
  const items = await AdminApproval.find({ status }).sort({ createdAt: -1 }).limit(50).lean();
  res.json({ enabled: require('../middleware/twoPerson').enabled(), me: String(req.session.user.id), items: items.map(i => ({ id: String(i._id), action: i.action, summary: i.summary, reason: i.reason, requestedBy: i.requestedByEmail, mine: i.requestedBy === String(req.session.user.id), status: i.status, createdAt: i.createdAt, decidedBy: i.decidedByEmail, result: i.result })) });
}
async function decide(req, res) {
  const decision = req.body.decision;
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Choose approve or reject.' });
  const item = await AdminApproval.findById(String(req.params.id));
  if (!item || item.status !== 'pending') return res.status(404).json({ error: 'This request was already handled.' });
  if (item.requestedBy === String(req.session.user.id)) return res.status(403).json({ error: 'A different administrator must decide this request.' });
  const me = await User.findById(req.session.user.id).select('email').lean();
  const claimed = await AdminApproval.findOneAndUpdate({ _id: item._id, status: 'pending' }, { status: decision === 'approve' ? 'approved' : 'rejected', decidedByEmail: me?.email, decidedAt: new Date(), decisionNote: req.auditReason }, { new: true });
  if (!claimed) return res.status(409).json({ error: 'This request was just handled.' });
  if (decision === 'reject') { await recordAdminAction(req, 'approval_rejected', String(item._id), { summary: item.summary }); return res.json({ message: 'Request rejected.' }); }
  const handler = { fund: adminController.fundAccount, delete_customer: adminController.deleteCustomer }[item.action];
  const fakeReq = Object.assign(Object.create(req), { body: { ...(item.payload?.body || {}) }, params: { ...(item.payload?.params || {}) }, auditReason: item.reason, _approved: true });
  let code = 200, out = {};
  const fakeRes = { status(c) { code = c; return this; }, json(o) { out = o; return this; }, set() { return this; }, send(o) { out = o; return this; } };
  try { await handler(fakeReq, fakeRes); } catch (e) { code = 500; out = { error: e.message }; }
  const failed = code >= 400;
  await AdminApproval.updateOne({ _id: item._id }, { status: failed ? 'failed' : 'approved', result: String(out.message || out.error || '').slice(0, 300) });
  await recordAdminAction(req, 'approval_approved', String(item._id), { summary: item.summary, requestedBy: item.requestedByEmail, failed });
  if (failed) return res.status(400).json({ error: 'Approved, but it could not be completed: ' + (out.error || 'unknown error') });
  res.json({ message: 'Approved and completed. ' + (out.message || '') });
}
module.exports = { list, decide };
