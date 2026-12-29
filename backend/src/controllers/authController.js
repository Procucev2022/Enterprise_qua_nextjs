const authService = require('../services/authService');
const { logger } = require('../services/loggerService');
const { VALIDATION_SCHEMAS, validatePayload, AUTH_MESSAGES, ADMIN_SESSION_AUDIT_ACTIONS, formatMessage, isProcucevCorporateEmail } = require('../config/constants');
const { normalize10DigitMobileInput } = require('../config/validationSchemas');
const { extractToken } = require('../middleware/auth');
const vendorPresenceService = require('../services/vendorPresenceService');
const vendorDirectorySessionQueries = require('../db/vendorDirectorySessionQueries');
const loginLogsQueries = require('../db/loginLogsQueries');
const identityQueries = require('../db/identityQueries');
const storeService = require('../services/storeService');
const pool = require('../db/pool');

function getClientIp(req) {
  return req.ip || (req.headers && req.headers['x-forwarded-for']) || null;
}

function respondIfAuthStorageUnavailable(res, err) {
  if (err?.code !== 'PERSISTENCE_UNAVAILABLE') return false;
  res.status(503).json({
    success: false,
    retryable: true,
    error: AUTH_MESSAGES.AUTH_STORAGE_UNAVAILABLE,
  });
  return true;
}

async function recordSuccessfulLogin(user, ipAddress, authenticationMethod, userAgent = null) {
  try {
    const resolvedType = loginLogsQueries.normalizeUserType(user.role) || 'buyer';

    await loginLogsQueries.recordLoginLog({
      userId: user.id,
      userName: user.name,
      fullName: user.name,
      email: user.email,
      phoneNumber: user.mobile,
      // login_logs.company_name is NOT NULL, so an account with no company on
      // record is stored as an empty value rather than a placeholder company.
      companyName: user.orgName || user.companyName || '',
      userType: resolvedType,
      role: resolvedType,
      portal: resolvedType,
      ipAddress,
      userAgent,
    });

    if (resolvedType === 'admin' && typeof storeService.addAuditLogDurably === 'function') {
      await storeService.addAuditLogDurably({
        user: user.name || user.email,
        userEmail: user.email,
        userRole: 'admin',
        action: formatMessage(ADMIN_SESSION_AUDIT_ACTIONS.LOGIN, { method: authenticationMethod || 'password' }),
        category: 'ADMIN_SESSION',
        ipAddress,
      });
    }
  } catch (error) {
    logger.error('Login succeeded but login history could not be persisted', {
      error,
      operation: 'record-successful-login',
      authenticationMethod,
      userIdPresent: Boolean(user.id),
      userRole: user.role || 'unknown',
    }, 'AUTH_CONTROLLER');
  }
}

async function login(req, res, next) {
  try {
    const rawBody = req.body || {};
    const email = typeof rawBody.email === 'string' ? rawBody.email.trim().toLowerCase() : rawBody.email;
    const password = typeof rawBody.password === 'string' ? rawBody.password.trim() : rawBody.password;
    const code = typeof rawBody.code === 'string' ? rawBody.code.trim() : rawBody.code;
    const mobile = normalize10DigitMobileInput(rawBody.mobile);
    const ipAddress = getClientIp(req);

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.login, { email, password, code, mobile });
    if (!isValid) {
      return res.status(400).json({ success: false, error: Object.values(errors)[0] });
    }

    const userAgent = (req.headers && req.headers['user-agent']) || null;

    if (code) {
      const result = await authService.verifyOtp(email, code, ipAddress, mobile);
      if (result && result.success && result.user) {
        await recordSuccessfulLogin(result.user, ipAddress, 'otp', userAgent);
      }
      return res.json(result);
    }

    if (password) {
      const result = await authService.authenticateWithPassword(email, password, ipAddress, mobile);
      if (result && result.success && result.user) {
        await recordSuccessfulLogin(result.user, ipAddress, 'password', userAgent);
      }
      return res.json(result);
    }

    return res.status(400).json({ success: false, error: AUTH_MESSAGES.PASSWORD_OR_CODE_REQUIRED });
  } catch (err) {
    logger.warn(
      'Login failure in authController',
      {
        error: err,
        hasEmail: Boolean(req.body?.email),
        hasPassword: Boolean(req.body?.password),
        hasCode: Boolean(req.body?.code),
      },
      'AUTH_CONTROLLER'
    );
    if (respondIfAuthStorageUnavailable(res, err)) return;
    if (err?.code === 'EMAIL_OTP_VERIFICATION_REQUIRED' || err?.requiresVerification === true) {
      return res.status(err.statusCode || 403).json({
        success: false,
        code: err.code || 'EMAIL_OTP_VERIFICATION_REQUIRED',
        requiresVerification: true,
        error: err.message || AUTH_MESSAGES.PROCUCEV_EMAIL_VERIFICATION_REQUIRED,
      });
    }
    return res.status(401).json({ success: false, error: err.message || AUTH_MESSAGES.AUTH_FAILED_FALLBACK });
  }
}

async function requestOtp(req, res, next) {
  try {
    const rawBody = req.body || {};
    const email = typeof rawBody.email === 'string' ? rawBody.email.trim().toLowerCase() : rawBody.email;
    const mobile = normalize10DigitMobileInput(rawBody.mobile);
    const { roleHint, isRegistration } = rawBody;
    const ipAddress = getClientIp(req);

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.requestOtp, { email, mobile, roleHint, isRegistration });
    if (!isValid) {
      return res.status(400).json({ success: false, error: Object.values(errors)[0] });
    }

    const result = await authService.requestOtp(email, mobile, roleHint, ipAddress, isRegistration);
    res.json(result);
  } catch (err) {
    logger.warn('OTP request failed in authController', {
      error: err,
      hasEmail: Boolean(req.body?.email),
      hasMobile: Boolean(req.body?.mobile),
    }, 'AUTH_CONTROLLER');
    if (respondIfAuthStorageUnavailable(res, err)) return;
    if (err?.code === 'ACCOUNT_VERIFICATION_REQUIRED' || err?.requiresVerification === true) {
      return res.status(err.statusCode || 403).json({
        success: false,
        code: 'ACCOUNT_VERIFICATION_REQUIRED',
        requiresVerification: true,
        message: err.message || AUTH_MESSAGES.ACCOUNT_VERIFICATION_REQUIRED,
        error: err.message || AUTH_MESSAGES.ACCOUNT_VERIFICATION_REQUIRED,
      });
    }
    return res.status(400).json({ success: false, error: err.message || AUTH_MESSAGES.OTP_REQUEST_EMAIL_REQUIRED });
  }
}

async function verifyOtp(req, res, next) {
  try {
    const rawBody = req.body || {};
    const email = typeof rawBody.email === 'string' ? rawBody.email.trim().toLowerCase() : rawBody.email;
    const code = typeof rawBody.code === 'string' ? rawBody.code.trim() : rawBody.code;
    const mobile = normalize10DigitMobileInput(rawBody.mobile);
    const ipAddress = getClientIp(req);

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.verifyOtp, { email, code, mobile });
    if (!isValid) {
      return res.status(400).json({ success: false, error: Object.values(errors)[0] });
    }

    const result = await authService.verifyOtp(email, code, ipAddress, mobile);
    res.json(result);
  } catch (err) {
    logger.warn('OTP verification failed in authController', {
      error: err,
      hasEmail: Boolean(req.body?.email),
      hasMobile: Boolean(req.body?.mobile),
      hasCode: Boolean(req.body?.code),
    }, 'AUTH_CONTROLLER');
    if (respondIfAuthStorageUnavailable(res, err)) return;
    return res.status(400).json({ success: false, error: err.message || AUTH_MESSAGES.INVALID_OTP_FALLBACK });
  }
}

async function register(req, res, next) {
  try {
    const {
      name,
      email,
      password,
      mobile,
      role,
      orgName,
      street,
      streetAddress,
      address,
      registeredAddress,
      city,
      state,
      pincode,
      country,
      gstin,
      gstNumber,
      gst,
      pan,
      panNumber,
      emailOtp,
      mobileOtp,
      code,
    } = req.body || {};
    const ipAddress = getClientIp(req);
    const resolvedStreet = street || streetAddress;
    const resolvedAddress = address || registeredAddress;
    const resolvedGstin = gstin || gstNumber || gst;
    const resolvedPan = pan || panNumber;

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.register, {
      name,
      email,
      password,
      mobile,
      role,
      orgName,
      street: resolvedStreet,
      address: resolvedAddress,
      city,
      state,
      pincode,
      country,
      gstin: resolvedGstin,
      pan: resolvedPan,
      emailOtp,
      mobileOtp,
      code,
    });
    if (!isValid) {
      return res.status(400).json({ success: false, error: Object.values(errors)[0] });
    }

    const result = await authService.registerUser(
      {
        name,
        email,
        password,
        mobile,
        role,
        orgName,
        street: resolvedStreet,
        address: resolvedAddress,
        city,
        state,
        pincode,
        country,
        gstin: resolvedGstin,
        pan: resolvedPan,
        emailOtp,
        mobileOtp,
        code,
      },
      ipAddress
    );
    res.status(201).json(result);
  } catch (err) {
    logger.warn(
      'Registration failed in authController',
      { error: err.message, email: req.body?.email },
      'AUTH_CONTROLLER'
    );
    if (respondIfAuthStorageUnavailable(res, err)) return;
    return res.status(400).json({ success: false, error: err.message || AUTH_MESSAGES.AUTH_FAILED_FALLBACK });
  }
}

async function getSession(req, res, next) {
  try {
    const token = extractToken(req);

    if (!token) {
      return res.status(401).json({ success: false, error: AUTH_MESSAGES.NO_SESSION_TOKEN });
    }

    const verification = await authService.assertSessionActive(token);
    if (!verification.valid) {
      if (verification.error === AUTH_MESSAGES.SESSION_CHECK_UNAVAILABLE) {
        return res.status(503).json({
          success: false,
          retryable: true,
          error: AUTH_MESSAGES.SESSION_CHECK_UNAVAILABLE,
        });
      }
      return res.status(401).json({ success: false, error: verification.error || AUTH_MESSAGES.INVALID_SESSION_FALLBACK });
    }

    let sessionUser = verification.user;
    const subjectId = sessionUser && (sessionUser.sub || sessionUser.id);
    if (pool.hasStorage() && subjectId && typeof identityQueries.findUserByUuid === 'function') {
      try {
        const freshUser = await identityQueries.findUserByUuid(subjectId);
        if (freshUser) {
          const refreshedEmail = freshUser.email || sessionUser.email;
          const isProcucevUser = isProcucevCorporateEmail(refreshedEmail);
          let resolvedEmailVerified;
          if (isProcucevUser) {
            if (
              authService.hasExplicitUnverifiedStatus({
                email: refreshedEmail,
                verificationStatus: freshUser.verificationStatus,
              })
            ) {
              resolvedEmailVerified = false;
            } else if (
              authService.isProcucevEmailVerified({
                ...sessionUser,
                ...freshUser,
                email: refreshedEmail,
                verificationStatus: freshUser.verificationStatus ?? sessionUser.verificationStatus,
              })
            ) {
              resolvedEmailVerified = true;
            } else if (typeof sessionUser.emailVerified === 'boolean') {
              resolvedEmailVerified = sessionUser.emailVerified;
            }
          } else if (typeof sessionUser.emailVerified === 'boolean' || freshUser.verificationStatus) {
            resolvedEmailVerified =
              String(freshUser.verificationStatus || '').toUpperCase() === 'EMAIL_VERIFIED' ||
              sessionUser.emailVerified === true;
          }

          const { parseCanonicalSubscriptionMode, reconcileBuyerSubscriptionFields, resolveBuyerSourcingMode } = require('../config/constants');
          let liveMode = freshUser.mode || null;
          let liveSubscriptionMode = freshUser.subscriptionMode || null;
          let liveSourcingMode = null;
          let liveSubscriptionPlan = null;

          const effectiveRole = freshUser.role || sessionUser.role;
          if (effectiveRole === 'buyer' && freshUser.email) {
            try {
              const storeService = require('../services/storeService');
              const buyerAccRaw = await storeService.getBuyerAccountByEmail?.(freshUser.email, {
                user: { id: subjectId, orgId: freshUser.orgId, email: freshUser.email },
              });
              const buyerAcc = reconcileBuyerSubscriptionFields(buyerAccRaw);
              if (buyerAcc) {
                const effectiveMode = resolveBuyerSourcingMode(buyerAcc, buyerAcc.sourcingMode);
                const paidPlanMode = ['version_1', 'version_2', 'version_3', 'unlimited'].includes(
                  String(buyerAcc.subscriptionPlan || '').toLowerCase()
                );
                if (paidPlanMode) {
                  liveMode = buyerAcc.mode || effectiveMode || liveMode;
                  liveSubscriptionMode = buyerAcc.subscriptionMode || effectiveMode || liveSubscriptionMode;
                  liveSourcingMode = effectiveMode || buyerAcc.sourcingMode || liveSourcingMode;
                } else {
                  liveMode = effectiveMode;
                  liveSubscriptionMode = effectiveMode;
                  liveSourcingMode = effectiveMode;
                }
                liveSubscriptionPlan = buyerAcc.subscriptionPlan || 'free_trial';
              }
            } catch {
              // Best-effort buyer account fallback when user/org mode columns are unset
            }
          } else if (effectiveRole === 'vendor' && freshUser.email) {
            try {
              const storeService = require('../services/storeService');
              const vendorAcc = await storeService.getVendorByIdWithDBFallback?.(freshUser.email, 'all', { fresh: true });
              if (vendorAcc) {
                liveMode = vendorAcc.mode || liveMode || vendorAcc.subscriptionPlan || null;
                liveSubscriptionMode = vendorAcc.subscriptionMode || liveSubscriptionMode || vendorAcc.subscriptionPlan || null;
                liveSubscriptionPlan = vendorAcc.subscriptionPlan || null;
              }
            } catch {
              // Best-effort vendor record fallback
            }
          }

          const parsedLiveMode = parseCanonicalSubscriptionMode(liveSubscriptionMode || liveMode);
          if (parsedLiveMode) {
            liveMode = parsedLiveMode.mode;
            liveSubscriptionMode = parsedLiveMode.subscriptionMode;
            liveSourcingMode = parsedLiveMode.sourcingMode;
            liveSubscriptionPlan = liveSubscriptionPlan || (effectiveRole === 'vendor' ? parsedLiveMode.sellerPlan : parsedLiveMode.buyerPlan);
          }

          sessionUser = {
            ...sessionUser,
            id: freshUser.id || sessionUser.id || subjectId,
            email: refreshedEmail,
            name: freshUser.name || sessionUser.name,
            role: effectiveRole,
            orgId: freshUser.orgId ?? sessionUser.orgId,
            orgName: freshUser.orgName || sessionUser.orgName,
            mobile: freshUser.mobile || sessionUser.mobile,
            passwordChangeRequired: freshUser.resetPasswordRequired === true,
            vendorMasterUploaded: freshUser.vendorMasterUploaded === true || sessionUser.vendorMasterUploaded === true,
            mode: liveMode || null,
            subscriptionMode: liveSubscriptionMode || null,
            ...(liveSourcingMode ? { sourcingMode: liveSourcingMode } : {}),
            ...(liveSubscriptionPlan ? { subscriptionPlan: liveSubscriptionPlan } : {}),
            ...(freshUser.verificationStatus ? { verificationStatus: freshUser.verificationStatus } : {}),
            ...(typeof resolvedEmailVerified === 'boolean' ? { emailVerified: resolvedEmailVerified } : {}),
          };
        }
      } catch (refreshErr) {
        logger.warn('Could not refresh live user attributes during session check', {
          error: refreshErr.message,
          userId: subjectId,
        }, 'AUTH_CONTROLLER');
      }
    }

    res.json({
      success: true,
      user: sessionUser,
    });
  } catch (err) {
    logger.error('Error fetching session', err, 'AUTH_CONTROLLER');
    next(err);
  }
}

async function logout(req, res, next) {
  try {
    const ipAddress = getClientIp(req);
    const token = extractToken(req);
    // This route is public, so the account being signed out comes only from the
    // verified session token. The request body is not trusted to name it.
    const decoded = token ? authService.verifySessionToken(token) : null;
    const sessionUser = decoded && decoded.valid && decoded.user ? decoded.user : null;
    const userEmail = sessionUser ? sessionUser.email : null;
    if (token) {
      try {
        if (sessionUser) {
          const reason = (req.body && req.body.logoutReason) || 'MANUAL';
          if (sessionUser.sessionId) {
            await vendorDirectorySessionQueries.closeSession(sessionUser.sessionId, { logoutReason: reason });
          }
          await loginLogsQueries.recordLogoutLog({
            email: sessionUser.email,
            userUuid: sessionUser.id || sessionUser.uuid,
            logoutReason: reason,
          });
        }
      } catch (sessionErr) {
        logger.warn('Failed to close directory session on logout', { error: sessionErr.message }, 'AUTH_CONTROLLER');
      }
      // Awaited: the revocation is a database write now, and answering "logged
      // out" before it lands would let the very next request through.
      const revoked = await authService.revokeSessionToken(token);
      if (!revoked) {
        logger.warn(
          'Logout could not record the token revocation, so the session may remain valid until it expires',
          { userEmail, ipAddress },
          'AUTH_CONTROLLER'
        );
        return res.status(503).json({
          success: false,
          retryable: true,
          error: AUTH_MESSAGES.LOGOUT_REVOCATION_FAILED,
        });
      }
    }
    // A request with no valid session has no account to attribute, so nothing is
    // recorded against one.
    if (userEmail) {
      vendorPresenceService.clearPresence(userEmail);
      logger.audit(`User logged out: ${userEmail}`, userEmail, { ipAddress });
      const resolvedLogoutRole = loginLogsQueries.normalizeUserType(sessionUser?.role);
      if (resolvedLogoutRole === 'admin' && typeof storeService.addAuditLogDurably === 'function') {
        try {
          await storeService.addAuditLogDurably({
            user: sessionUser.name || userEmail,
            userEmail,
            userRole: 'admin',
            action: formatMessage(ADMIN_SESSION_AUDIT_ACTIONS.LOGOUT, {
              reason: (req.body && req.body.logoutReason) || 'MANUAL',
            }),
            category: 'ADMIN_SESSION',
            ipAddress,
          });
        } catch (auditErr) {
          logger.warn('Could not persist admin logout audit entry', { error: auditErr.message }, 'AUTH_CONTROLLER');
        }
      }
    }
    return res.json({ success: true, message: AUTH_MESSAGES.LOGOUT_SUCCESS });
  } catch (err) {
    logger.error('Error logging out', err, 'AUTH_CONTROLLER');
    return next(err);
  }
}

/**
 * Change the signed-in account's own password.
 *
 * Runs behind `authenticate`, so the target account comes from the verified
 * session claims and never from the request body — a caller cannot nominate
 * somebody else's account to change.
 */
async function changePassword(req, res, next) {
  try {
    const rawBody = req.body || {};
    const currentPassword = typeof rawBody.currentPassword === 'string'
      ? rawBody.currentPassword.trim()
      : rawBody.currentPassword;
    const newPassword = typeof rawBody.newPassword === 'string'
      ? rawBody.newPassword.trim()
      : rawBody.newPassword;
    const { code, verificationCode, resetToken } = rawBody;
    const effectiveCode = code || verificationCode;
    const ipAddress = getClientIp(req);

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.changePassword, {
      currentPassword,
      newPassword,
      code: effectiveCode,
      verificationCode: effectiveCode,
      resetToken,
    });
    if (!isValid) {
      return res.status(400).json({ success: false, error: Object.values(errors)[0] });
    }

    if (!currentPassword && !effectiveCode && !resetToken) {
      return res.status(400).json({
        success: false,
        error: AUTH_MESSAGES.CHANGE_PASSWORD_FIELDS_REQUIRED,
      });
    }

    const result = await authService.changePassword({
      userUuid: req.user?.sub,
      email: req.user?.email,
      currentPassword,
      newPassword,
      code: effectiveCode,
      resetToken,
      ipAddress,
    });
    return res.json(result);
  } catch (err) {
    logger.warn(
      'Password change failed in authController',
      { error: err.message, email: req.user?.email },
      'AUTH_CONTROLLER'
    );
    if (respondIfAuthStorageUnavailable(res, err)) return;
    return res.status(400).json({
      success: false,
      error: err.message || AUTH_MESSAGES.CHANGE_PASSWORD_WRITE_FAILED,
    });
  }
}

async function completeBuyerOnboarding(req, res, next) {
  try {
    const ipAddress = getClientIp(req);
    const rawBody = req.body || {};
    const normalizedBody = {
      ...rawBody,
      currentPassword: typeof rawBody.currentPassword === 'string'
        ? rawBody.currentPassword.trim()
        : rawBody.currentPassword,
      newPassword: typeof rawBody.newPassword === 'string'
        ? rawBody.newPassword.trim()
        : rawBody.newPassword,
    };
    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.completeBuyerOnboarding, normalizedBody);
    if (!isValid) {
      return res.status(400).json({ success: false, error: Object.values(errors)[0] });
    }

    const result = await authService.completeBuyerOnboarding(req.user, normalizedBody, ipAddress);
    return res.json(result);
  } catch (err) {
    logger.warn(
      'Buyer onboarding failed in authController',
      { error: err.message, email: req.user?.email },
      'AUTH_CONTROLLER'
    );
    if (respondIfAuthStorageUnavailable(res, err)) return;
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to complete buyer onboarding profile.',
    });
  }
}

async function listUsers(req, res, next) {
  try {
    const rawLimit = req && req.query && req.query.limit;
    const limit = rawLimit ? Math.min(Math.max(parseInt(rawLimit, 10) || 200, 1), 500) : 200;
    const users = await authService.getAllUsers(limit);
    res.json({ success: true, count: users.length, data: users });
  } catch (err) {
    logger.error('Error listing users', err, 'AUTH_CONTROLLER');
    next(err);
  }
}

async function requestVendorDirectoryOtp(req, res, next) {
  try {
    const { email } = req.body || {};
    const ipAddress = getClientIp(req);

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.vendorDirectoryOtpRequest, { email });
    if (!isValid) {
      return res.status(400).json({ success: false, error: Object.values(errors)[0] });
    }

    const result = await authService.requestVendorDirectoryOtp(email, ipAddress);
    return res.json(result);
  } catch (err) {
    logger.warn(
      'Vendor directory OTP request failure in authController',
      { error: err, hasEmail: Boolean(req.body && req.body.email) },
      'AUTH_CONTROLLER'
    );
    if (respondIfAuthStorageUnavailable(res, err)) return;
    const status = err.message === AUTH_MESSAGES.VENDOR_DIRECTORY_CM_ONLY ? 403 : 400;
    return res.status(status).json({ success: false, error: err.message || AUTH_MESSAGES.OTP_DELIVERY_FAILED });
  }
}

async function verifyVendorDirectoryOtp(req, res, next) {
  try {
    const { email, code } = req.body || {};
    const ipAddress = getClientIp(req);
    const userAgent = (req.headers && req.headers['user-agent']) || '';

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.vendorDirectoryOtpVerify, { email, code });
    if (!isValid) {
      return res.status(400).json({ success: false, error: Object.values(errors)[0] });
    }

    const result = await authService.verifyVendorDirectoryOtp(email, code, ipAddress, userAgent);
    return res.json(result);
  } catch (err) {
    if (err.code === 'PERSISTENCE_UNAVAILABLE') {
      logger.error('Vendor directory OTP verification could not persist its session', {
        error: err,
        hasEmail: Boolean(req.body && req.body.email),
      }, 'AUTH_CONTROLLER');
      return res.status(503).json({
        success: false,
        retryable: true,
        error: AUTH_MESSAGES.VENDOR_DIRECTORY_SESSION_STORAGE_UNAVAILABLE,
      });
    }
    logger.warn('Vendor directory OTP verification failure in authController', {
      error: err,
      hasEmail: Boolean(req.body && req.body.email),
    }, 'AUTH_CONTROLLER');
    const status = err.message === AUTH_MESSAGES.VENDOR_DIRECTORY_CM_ONLY ? 403 : 401;
    return res.status(status).json({ success: false, error: err.message || AUTH_MESSAGES.VENDOR_DIRECTORY_OTP_INVALID });
  }
}

module.exports = {
  getClientIp,
  extractToken,
  login,
  requestOtp,
  verifyOtp,
  register,
  getSession,
  logout,
  changePassword,
  completeBuyerOnboarding,
  listUsers,
  requestVendorDirectoryOtp,
  verifyVendorDirectoryOtp,
};
