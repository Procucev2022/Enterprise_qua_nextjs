const storeService = require('../services/storeService');
const { logger } = require('../services/loggerService');

/**
 * Resolve the authenticated caller to a notification recipient.
 *
 * A vendor's notifications are keyed by their vendor-record id, a buyer's by
 * their Neon buyer-account id — both resolved server-side from the session
 * email, never taken from the request. Category managers and admins have no
 * notification inbox of their own (they oversee, they are not a recipient), so
 * they resolve to null and every endpoint treats that as an empty inbox rather
 * than an error — a shared notification bell can call this for any role.
 */
async function resolveRecipient(req) {
  if (!req || !req.user) return null;
  if (req.user.role === 'vendor') {
    if (req.user.vendorId) return { type: 'vendor', id: req.user.vendorId };
    const vendor = storeService.getVendorById(req.user.email, 'all')
      || (typeof storeService.getVendorByIdWithDBFallback === 'function'
        ? await storeService.getVendorByIdWithDBFallback(req.user.email, 'all')
        : null);
    if (vendor) {
      req.user.vendorId = vendor.id;
      return { type: 'vendor', id: vendor.id };
    }
    return null;
  }
  if (req.user.role === 'buyer') {
    if (req.user.buyerAccountId || req.user.buyerId) {
      return { type: 'buyer', id: req.user.buyerAccountId || req.user.buyerId };
    }
    const account = await storeService.getBuyerAccountByEmail(req.user.email, { user: req.user });
    if (account) {
      req.user.buyerAccountId = account.id;
      return { type: 'buyer', id: account.id };
    }
    return null;
  }
  return null;
}

async function listNotifications(req, res, next) {
  try {
    if (typeof res.set === 'function') {
      res.set('Cache-Control', 'no-store');
    }
    const recipient = await resolveRecipient(req);
    if (!recipient) {
      return res.json({ success: true, data: [], unreadCount: 0 });
    }
    const parsedLimit = req.query && req.query.limit ? Number(req.query.limit) : null;
    const limit = (parsedLimit && Number.isInteger(parsedLimit) && parsedLimit > 0) ? Math.min(parsedLimit, 200) : 50;
    const { data, unreadCount } = typeof storeService.getNotificationsSummaryForDurably === 'function'
      ? await storeService.getNotificationsSummaryForDurably(recipient.type, recipient.id, limit)
      : {
          data: storeService.getNotificationsFor(recipient.type, recipient.id, limit),
          unreadCount: storeService.getUnreadNotificationCountFor(recipient.type, recipient.id),
        };
    logger.info(
      'Fetching notifications',
      { recipientType: recipient.type, count: data.length, unreadCount, limit },
      'NOTIFICATION_CONTROLLER'
    );
    res.json({ success: true, data, unreadCount });
  } catch (err) {
    logger.error('Error fetching notifications', err, 'NOTIFICATION_CONTROLLER');
    next(err);
  }
}

async function markRead(req, res, next) {
  try {
    const recipient = await resolveRecipient(req);
    if (!recipient) {
      return res.status(404).json({ success: false, error: 'Notification not found.' });
    }
    const updated = await storeService.markNotificationReadDurably(req.params.id, recipient.type, recipient.id);
    if (!updated) {
      // Another recipient's notification reports as "not found", the same as an
      // id that does not exist, so ids cannot be probed.
      return res.status(404).json({ success: false, error: 'Notification not found.' });
    }
    res.json({ success: true, data: updated });
  } catch (err) {
    logger.error('Error marking notification read', err, 'NOTIFICATION_CONTROLLER');
    next(err);
  }
}

async function markAllRead(req, res, next) {
  try {
    const recipient = await resolveRecipient(req);
    if (!recipient) {
      return res.json({ success: true, updated: 0 });
    }
    const updated = await storeService.markAllNotificationsReadDurably(recipient.type, recipient.id);
    res.json({ success: true, updated });
  } catch (err) {
    logger.error('Error marking all notifications read', err, 'NOTIFICATION_CONTROLLER');
    next(err);
  }
}

module.exports = {
  resolveRecipient,
  listNotifications,
  markRead,
  markAllRead,
};
