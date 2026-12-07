const express = require('express');
const router = express.Router();
const adminAccountsController = require('../controllers/adminAccountsController');
const { authenticate, requireRole } = require('../middleware/auth');

router.use(authenticate, requireRole('admin'));
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  next();
});

router.get('/', adminAccountsController.listAccounts);
router.post('/', adminAccountsController.createAccount);
router.patch('/:id/convert-role', adminAccountsController.convertAccountRole);
router.delete('/:id', adminAccountsController.deleteAccount);

module.exports = router;
