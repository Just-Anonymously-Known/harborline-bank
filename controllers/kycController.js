const User = require('../models/User');
const KycSubmission = require('../models/KycSubmission');
const { notify } = require('../services/notificationService');
const { recordAdminAction } = require('../services/auditService');
const { money } = require('../utils/finance');

const TYPES = ['passport', 'national_id', 'drivers_license', 'voters_card'];
const approvedDailyCents = () => Math.round((Number(process.env.KYC_DAILY_LIMIT) || 250000) * 100);

async function status(req, res) {
  const user = await User.findById(req.session.user.id).select('kycStatus kycApprovedAt dailyTransferLimitCents').lean();
  const last = await KycSubmission.findOne({ userId: req.session.user.id }).sort({ createdAt: -1 }).lean();
  res.json({ status: user.kycStatus || 'none', approvedAt: user.kycApprovedAt || null, dailyLimit: money(user.dailyTransferLimitCents), approvedDailyLimit: money(approvedDailyCents()), submission: last ? { idType: last.idType, idLast4: last.idLast4, submittedAt: last.createdAt, reviewNote: last.reviewNote || '' } : null });
}
async function submit(req, res) {
  const { idType, idNumber, image } = req.body || {};
  if (!TYPES.includes(idType)) return res.status(400).json({ error: 'Choose an ID type.' });
  const num = String(idNumber || '').replace(/\s/g, '');
  if (num.length < 5 || num.length > 30) return res.status(400).json({ error: 'Enter the ID number shown on your document.' });
  if (typeof image !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image) || image.length > 900000) return res.status(400).json({ error: 'Upload a clear photo of the ID (JPG, PNG or WebP, under about 600 KB).' });
  const user = await User.findById(req.session.user.id).select('kycStatus');
  if (user.kycStatus === 'pending') return res.status(400).json({ error: 'Your documents are already being reviewed.' });
  if (user.kycStatus === 'approved') return res.status(400).json({ error: 'Your identity is already verified.' });
  await KycSubmission.create({ userId: user._id, idType, idLast4: num.slice(-4), image });
  user.kycStatus = 'pending'; await user.save();
  await notify(user._id, 'Documents received', 'We are reviewing your ID. This usually takes one business day.');
  res.status(201).json({ message: 'Documents sent. We will notify you once they are reviewed.' });
}
async function adminList(req, res) {
  const filter = ['pending', 'approved', 'rejected'].includes(req.query.status) ? { status: req.query.status } : { status: 'pending' };
  const items = await KycSubmission.find(filter).sort({ createdAt: -1 }).limit(100).populate('userId', 'name email').lean();
  res.json({ items: items.map(i => ({ id: String(i._id), name: i.userId?.name || '—', email: i.userId?.email || '—', idType: i.idType, idLast4: i.idLast4, status: i.status, submittedAt: i.createdAt, reviewNote: i.reviewNote || '' })) });
}
async function adminImage(req, res) {
  const item = await KycSubmission.findById(String(req.params.id)).select('+image').lean();
  if (!item) return res.status(404).json({ error: 'Submission not found.' });
  await recordAdminAction(req, 'view_kyc_document', String(item._id), { customer: String(item.userId) });
  res.set('Cache-Control', 'no-store');
  res.json({ image: item.image || '' });
}
async function adminDecide(req, res) {
  const decision = req.body.decision;
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Choose approve or reject.' });
  const item = await KycSubmission.findOneAndUpdate({ _id: String(req.params.id), status: 'pending' }, { status: decision === 'approve' ? 'approved' : 'rejected', reviewNote: req.auditReason, reviewedBy: String(req.session.user.id), reviewedAt: new Date() }, { new: true });
  if (!item) return res.status(404).json({ error: 'Already reviewed or not found.' });
  const user = await User.findById(item.userId);
  if (decision === 'approve') {
    user.kycStatus = 'approved'; user.kycApprovedAt = new Date();
    user.dailyTransferLimitCents = Math.max(user.dailyTransferLimitCents || 0, approvedDailyCents());
    await user.save();
    await notify(user._id, 'Identity verified', 'Your identity is verified and your higher limits are now active.');
  } else {
    user.kycStatus = 'rejected'; await user.save();
    await KycSubmission.updateOne({ _id: item._id }, { $unset: { image: 1 } });
    await notify(user._id, 'Verification needs attention', 'We could not verify your ID: ' + req.auditReason + ' You can upload a new photo.');
  }
  await recordAdminAction(req, 'kyc_decision', String(item._id), { decision, customer: user.email });
  res.json({ message: decision === 'approve' ? 'Customer verified and limits raised.' : 'Submission rejected.' });
}
module.exports = { status, submit, adminList, adminImage, adminDecide };
