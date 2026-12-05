const AdminApproval = require('../models/AdminApproval');
const User = require('../models/User');
const { cents, fmtMoney } = require('../utils/finance');

const enabled = () => String(process.env.TWO_PERSON_APPROVAL || 'off').toLowerCase() === 'on';
const threshold = () => Math.round((Number(process.env.FUNDING_APPROVAL_THRESHOLD) || 100000) * 100);

function guard(action) {
  return async (req, res, next) => {
    if (req._approved || !enabled()) return next();
    let summary;
    if (action === 'fund') {
      const c = cents(req.body.amount);
      if (!c || c < threshold()) return next();
      summary = 'Fund $' + fmtMoney(c) + ' to ' + (req.body.email || req.body.accountNumber);
    } else {
      const u = await User.findById(String(req.params.id)).select('email').lean();
      summary = 'Delete customer ' + (u ? u.email : req.params.id);
    }
    const me = await User.findById(req.session.user.id).select('email').lean();
    await AdminApproval.create({ action, summary, payload: { body: req.body, params: req.params }, reason: req.auditReason, requestedBy: String(req.session.user.id), requestedByEmail: me?.email });
    res.status(202).json({ status: 'awaiting_approval', message: 'This needs a second administrator. It was added to the Approvals queue and nothing has changed yet.' });
  };
}
module.exports = { guard, enabled };
