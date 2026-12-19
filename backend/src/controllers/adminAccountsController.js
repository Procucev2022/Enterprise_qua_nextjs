// ==============================================================================
// ADMIN ACCOUNTS CONTROLLER
// ==============================================================================
// Handles live database listing, creation (Buyer / Vendor), atomic role
// conversion (Buyer <-> Vendor), and safe deletion behind admin RBAC.
// ==============================================================================

const pool = require('../db/pool');
const adminAccountsQueries = require('../db/adminAccountsQueries');
const directoryKPIQueries = require('../db/directoryKPIQueries');
const storeService = require('../services/storeService');
const mailerService = require('../services/mailerService');
const { logger } = require('../services/loggerService');
const { VALIDATION_SCHEMAS, validatePayload } = require('../config/validationSchemas');
const {
  ADMIN_ACCOUNT_MESSAGES,
  PERSISTENCE_MESSAGES,
  ACCOUNT_CREDENTIALS_MAILBOX_CHANNEL,
} = require('../config/constants');

function buildClientIp(req) {
  return req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || 'unknown';
}

function setNoStore(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
}

function resolveActor(req) {
  const email = req.user.email;
  return { email, name: req.user.name || email };
}

async function recordAdminAudit(req, action) {
  const actor = resolveActor(req);
  await storeService.addAuditLogDurably({
    user: actor.name,
    userEmail: actor.email,
    userRole: 'admin',
    action,
    category: 'ADMIN_ACCOUNT_CONTROL',
    ipAddress: buildClientIp(req),
  });
}

function syncMemoryCollection(key, removeId, _emailField, _matchEmail, prependItem) {
  const list = storeService[key];
  if (!Array.isArray(list)) return 0;
  const prevLen = list.length;
  const filtered = list.filter((entry) => entry.id !== removeId);
  if (prependItem) filtered.unshift(prependItem);
  storeService[key] = filtered;
  return filtered.length - prevLen;
}

function syncStoreAccountsMemory({ targetId, email, buyerProfile = null, vendorProfile = null }) {
  const matchEmail = email.toLowerCase();
  syncMemoryCollection('buyerAccounts', targetId, 'corporateEmail', matchEmail, buyerProfile);
  const vendorDelta = syncMemoryCollection('vendors', targetId, 'email', matchEmail, vendorProfile);
  if (typeof storeService.vendorsTotal === 'number' && vendorDelta !== 0) {
    storeService.vendorsTotal = Math.max(0, storeService.vendorsTotal + vendorDelta);
  }
}

/**
 * GET /api/admin/accounts
 * Single-source-of-truth live DB read for admin account management.
 */
async function listAccounts(req, res, next) {
  try {
    setNoStore(res);
    const queryCheck = validatePayload(VALIDATION_SCHEMAS.adminAccountListQuery, req.query);
    if (!queryCheck.isValid) {
      return res.status(400).json({
        success: false,
        error: Object.values(queryCheck.errors)[0],
        details: queryCheck.errors,
      });
    }

    if (!pool.hasStorage()) {
      return res.status(503).json({
        success: false,
        error: PERSISTENCE_MESSAGES.DB_NOT_CONFIGURED,
      });
    }

    const {
      role = 'all',
      search = '',
      sortBy = 'registerDate',
      sortOrder = 'desc',
      limit = '',
      offset = '0',
    } = queryCheck.sanitizedData;

    logger.info('Listing admin portal accounts from live database', {
      role,
      hasSearch: Boolean(search),
      sortBy,
      sortOrder,
    }, 'ADMIN_ACCOUNTS_CONTROLLER');

    const snapshot = await adminAccountsQueries.listAdminAccounts({
      role,
      search,
      sortBy,
      sortOrder,
      limit: limit ? Number(limit) : null,
      offset: Number(offset),
    });

    res.json({
      success: true,
      accounts: snapshot.accounts,
      counts: snapshot.counts,
      totalMatching: snapshot.totalMatching,
      hasMore: snapshot.hasMore,
    });
  } catch (err) {
    logger.error('Failed to list admin accounts from database', err, 'ADMIN_ACCOUNTS_CONTROLLER');
    next(err);
  }
}

/**
 * POST /api/admin/accounts
 * Create a new Buyer or Vendor portal account with unique email and phone checks.
 */
async function createAccount(req, res, next) {
  try {
    setNoStore(res);
    const validation = validatePayload(VALIDATION_SCHEMAS.adminAccountCreate, req.body);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: Object.values(validation.errors)[0],
        details: validation.errors,
      });
    }

    if (!pool.hasStorage()) {
      return res.status(503).json({
        success: false,
        error: PERSISTENCE_MESSAGES.DB_NOT_CONFIGURED,
      });
    }

    const payload = validation.sanitizedData;
    const identityQueries = require('../db/identityQueries');
    const cleanEmail = String(payload.email).trim().toLowerCase();
    const normalizedPhone = identityQueries.normalizePhone(payload.phone);

    const dup = await adminAccountsQueries.checkDuplicateEmailOrPhone(cleanEmail, normalizedPhone);
    if (dup.emailConflict || dup.phoneConflict) {
      const conflictMsg = dup.emailConflict && dup.phoneConflict
        ? ADMIN_ACCOUNT_MESSAGES.EMAIL_AND_PHONE_EXIST
        : dup.phoneConflict
          ? ADMIN_ACCOUNT_MESSAGES.PHONE_ALREADY_EXISTS
          : ADMIN_ACCOUNT_MESSAGES.EMAIL_ALREADY_EXISTS;
      const details = {
        ...(dup.emailConflict ? { email: ADMIN_ACCOUNT_MESSAGES.EMAIL_ALREADY_EXISTS } : {}),
        ...(dup.phoneConflict ? { phone: ADMIN_ACCOUNT_MESSAGES.PHONE_ALREADY_EXISTS } : {}),
      };
      return res.status(409).json({
        success: false,
        error: conflictMsg,
        details,
      });
    }

    const { email: actorEmail } = resolveActor(req);
    const created = await adminAccountsQueries.createAdminAccount(payload, actorEmail);
    syncStoreAccountsMemory({
      targetId: created.account.id,
      email: created.account.email,
      buyerProfile: created.buyerProfile,
      vendorProfile: created.vendorProfile,
    });

    let credentialsEmailSent = false;
    try {
      const delivery = created.account.role === 'vendor'
        ? await mailerService.sendVendorCredentialsEmail({
            to: created.account.email,
            recipientName: created.account.name,
            buyerOrganizationName: created.account.companyName || 'Procucev Enterprise',
            vendorCode: created.account.id,
            tempPassword: created.temporaryPassword,
            contactPhone: created.account.phone,
            mailboxChannel: ACCOUNT_CREDENTIALS_MAILBOX_CHANNEL,
          })
        : await mailerService.sendBuyerCredentialsEmail({
            to: created.account.email,
            recipientName: created.account.name,
            tempPassword: created.temporaryPassword,
            contactPhone: created.account.phone,
            mobileNumber: created.account.phone,
            mailboxChannel: ACCOUNT_CREDENTIALS_MAILBOX_CHANNEL,
          });
      credentialsEmailSent = Boolean(delivery?.sent);
    } catch (mailErr) {
      logger.warn('Admin account created but credentials email dispatch failed', {
        accountId: created.account.id,
        role: created.account.role,
        email: created.account.email,
        error: mailErr?.message || String(mailErr),
      }, 'ADMIN_ACCOUNTS_CONTROLLER');
    }

    await recordAdminAudit(
      req,
      `Created ${created.account.role.toUpperCase()} account for ${created.account.email} (${created.account.phone})`
    );
    await directoryKPIQueries.invalidateDirectoryKpiCache();

    const counts = await adminAccountsQueries.getLiveAdminCounts();

    logger.info('Admin created portal account', {
      accountId: created.account.id,
      role: created.account.role,
      email: created.account.email,
      credentialsEmailSent,
      actorEmail,
    }, 'ADMIN_ACCOUNTS_CONTROLLER');

    res.status(201).json({
      success: true,
      message: ADMIN_ACCOUNT_MESSAGES.CREATED,
      account: created.account,
      buyerProfile: created.buyerProfile,
      vendorProfile: created.vendorProfile,
      credentialsEmailSent,
      counts,
    });
  } catch (err) {
    const errMsg = String(err?.message || '');
    if (err?.code === '23505' || /UNIQUE constraint failed:.*idx_user_email_phone_unique/i.test(errMsg)) {
      return res.status(409).json({
        success: false,
        error: ADMIN_ACCOUNT_MESSAGES.EMAIL_AND_PHONE_EXIST,
        details: {
          email: ADMIN_ACCOUNT_MESSAGES.EMAIL_ALREADY_EXISTS,
          phone: ADMIN_ACCOUNT_MESSAGES.PHONE_ALREADY_EXISTS,
        },
      });
    }
    logger.error('Failed to create portal account', err, 'ADMIN_ACCOUNTS_CONTROLLER');
    next(err);
  }
}

/**
 * PATCH /api/admin/accounts/:id/convert-role
 * Atomically switches a user's portal role between buyer and vendor and revokes active sessions.
 */
async function convertAccountRole(req, res, next) {
  try {
    setNoStore(res);
    const accountId = String(req.params.id).trim();
    if (!accountId) {
      return res.status(400).json({ success: false, error: ADMIN_ACCOUNT_MESSAGES.NOT_FOUND });
    }

    const validation = validatePayload(VALIDATION_SCHEMAS.adminAccountConvertRole, req.body);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: Object.values(validation.errors)[0],
        details: validation.errors,
      });
    }

    if (!pool.hasStorage()) {
      return res.status(503).json({
        success: false,
        error: PERSISTENCE_MESSAGES.DB_NOT_CONFIGURED,
      });
    }

    const existing = await adminAccountsQueries.findAccountById(accountId);
    if (!existing) {
      return res.status(404).json({
        success: false,
        error: ADMIN_ACCOUNT_MESSAGES.NOT_FOUND,
      });
    }

    if (existing.rawRole !== 'buyer' && existing.rawRole !== 'vendor') {
      return res.status(403).json({
        success: false,
        error: ADMIN_ACCOUNT_MESSAGES.CANNOT_MODIFY_STAFF,
      });
    }

    const requestedTarget = validation.sanitizedData.targetRole;
    const targetRole = requestedTarget || (existing.rawRole === 'buyer' ? 'vendor' : 'buyer');
    if (targetRole === existing.rawRole) {
      return res.status(400).json({
        success: false,
        error: ADMIN_ACCOUNT_MESSAGES.ALREADY_TARGET_ROLE,
      });
    }

    const { email: actorEmail } = resolveActor(req);
    const converted = await adminAccountsQueries.convertAdminAccountRole({
      account: existing,
      targetRole,
      actorEmail,
    });

    syncStoreAccountsMemory({
      targetId: converted.account.id,
      email: converted.account.email,
      buyerProfile: converted.buyerProfile,
      vendorProfile: converted.vendorProfile,
    });

    await recordAdminAudit(
      req,
      `Switched portal role for ${existing.email} from ${existing.rawRole} to ${targetRole} and revoked active JWT sessions`
    );
    await directoryKPIQueries.invalidateDirectoryKpiCache();

    const counts = await adminAccountsQueries.getLiveAdminCounts();

    logger.info('Admin converted portal account role', {
      accountId: existing.id,
      email: existing.email,
      fromRole: existing.rawRole,
      toRole: targetRole,
      actorEmail,
    }, 'ADMIN_ACCOUNTS_CONTROLLER');

    res.json({
      success: true,
      message: ADMIN_ACCOUNT_MESSAGES.CONVERTED,
      account: converted.account,
      buyerProfile: converted.buyerProfile,
      vendorProfile: converted.vendorProfile,
      counts,
    });
  } catch (err) {
    logger.error('Failed to convert portal account role', err, 'ADMIN_ACCOUNTS_CONTROLLER');
    next(err);
  }
}

/**
 * DELETE /api/admin/accounts/:id
 * Deletes a Buyer or Vendor account atomically, revokes active sessions, and logs an audit entry.
 */
async function deleteAccount(req, res, next) {
  try {
    setNoStore(res);
    const accountId = String(req.params.id).trim();
    if (!accountId) {
      return res.status(400).json({ success: false, error: ADMIN_ACCOUNT_MESSAGES.NOT_FOUND });
    }

    const requesterId = String(req.user.sub || req.user.id).trim();
    if (accountId === requesterId) {
      return res.status(403).json({
        success: false,
        error: ADMIN_ACCOUNT_MESSAGES.CANNOT_DELETE_SELF,
      });
    }

    if (!pool.hasStorage()) {
      return res.status(503).json({
        success: false,
        error: PERSISTENCE_MESSAGES.DB_NOT_CONFIGURED,
      });
    }

    const existing = await adminAccountsQueries.findAccountById(accountId);
    if (!existing) {
      return res.status(404).json({
        success: false,
        error: ADMIN_ACCOUNT_MESSAGES.NOT_FOUND,
      });
    }

    if (existing.rawRole !== 'buyer' && existing.rawRole !== 'vendor') {
      return res.status(403).json({
        success: false,
        error: ADMIN_ACCOUNT_MESSAGES.CANNOT_MODIFY_STAFF,
      });
    }
    if (String(existing.email).toLowerCase() === String(req.user.email).toLowerCase()) {
      return res.status(403).json({
        success: false,
        error: ADMIN_ACCOUNT_MESSAGES.CANNOT_DELETE_SELF,
      });
    }

    const { email: actorEmail } = resolveActor(req);
    const deleted = await adminAccountsQueries.deleteAdminAccount({ account: existing, actorEmail });
    syncStoreAccountsMemory({ targetId: deleted.removedId, email: deleted.removedEmail });

    await recordAdminAudit(
      req,
      `Deleted ${existing.rawRole.toUpperCase()} account ${existing.email} and revoked active JWT sessions`
    );
    await directoryKPIQueries.invalidateDirectoryKpiCache();

    const counts = await adminAccountsQueries.getLiveAdminCounts();

    logger.info('Admin deleted portal account', {
      removedId: deleted.removedId,
      removedEmail: deleted.removedEmail,
      removedRole: deleted.removedRole,
      actorEmail,
    }, 'ADMIN_ACCOUNTS_CONTROLLER');

    res.json({
      success: true,
      message: ADMIN_ACCOUNT_MESSAGES.DELETED,
      removedId: deleted.removedId,
      removedEmail: deleted.removedEmail,
      counts,
    });
  } catch (err) {
    logger.error('Failed to delete portal account', err, 'ADMIN_ACCOUNTS_CONTROLLER');
    next(err);
  }
}

module.exports = {
  listAccounts,
  createAccount,
  convertAccountRole,
  deleteAccount,
};
