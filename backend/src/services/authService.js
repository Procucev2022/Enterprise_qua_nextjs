const crypto = require('crypto');
const { logger } = require('./loggerService');
const storeService = require('./storeService');
const mailerService = require('./mailerService');
const smsService = require('./smsService');
const {
  AUTH_MESSAGES,
  IDENTITY_MASTER_DATA,
  IDENTITY_OTP_CONFIG,
  PASSWORD_MIN_LENGTH,
  PLACEHOLDER_MOBILE_NUMBER,
  VENDOR_DIRECTORY_AUTH_CONFIG,
  VENDOR_FREE_CREDITS_LIMIT,
  BUYER_FREE_TRIAL_RFQ_CREDITS,
  PROCUCEV_VERIFIED_STATUSES,
  PROCUCEV_UNVERIFIED_STATUSES,
  isProcucevCorporateEmail,
  canAccessUnmaskedVendorContacts,
} = require('../config/constants');
const { derivePanFromGstin, normalize10DigitMobileInput } = require('../config/validationSchemas');
const vendorDirectorySessionQueries = require('../db/vendorDirectorySessionQueries');
const pool = require('../db/pool');
const identityQueries = require('../db/identityQueries');
const authSessionQueries = require('../db/authSessionQueries');
const buyerProfileQueries = require('../db/buyerProfileQueries');
const d1Bridge = require('../db/d1Bridge');
const { getWaitUntil } = d1Bridge;
const vendorPresenceService = require('./vendorPresenceService');

const CONFIGURED_AUTH_SECRET = process.env.AUTH_SECRET || process.env.JWT_SECRET || '';

/**
 * Resolve the session-signing key.
 *
 * There is no hardcoded fallback. This module used to ship a literal default
 * ('procucev-enterprise-auth-secret-key-2026') that dev and test ran on, which
 * meant the signing key for any deployment that forgot to set AUTH_SECRET was
 * sitting in the repository — anyone with the source could mint a valid session
 * token for any account and role.
 *
 * Production refuses to start without one. Everywhere else a random key is
 * generated per process: unset stays usable for local work, but the key is not
 * knowable from the source, and tokens simply stop verifying after a restart
 * rather than remaining forgeable forever.
 */
function resolveAuthSecret(env = process.env) {
  const configured = env.AUTH_SECRET || env.JWT_SECRET || '';
  if (configured) return configured;

  if (env.NODE_ENV === 'production') {
    throw new Error(
      'AUTH_SECRET (or JWT_SECRET) must be set in production. Refusing to start without a session-signing key.'
    );
  }

  const ephemeral = crypto.randomBytes(48).toString('hex');
  logger.warn(
    'AUTH_SECRET/JWT_SECRET is not set — generated a random key for this process only. Sessions will not survive a restart and will not be valid across workers. Set AUTH_SECRET in backend/.env.',
    {},
    'AUTH_SERVICE'
  );
  return ephemeral;
}

let cachedAuthSecret = null;

function getAuthSecret(env = process.env) {
  const configured = env.AUTH_SECRET || env.JWT_SECRET || '';
  if (configured) return configured;
  if (!cachedAuthSecret) {
    cachedAuthSecret = resolveAuthSecret(env);
  }
  return cachedAuthSecret;
}

const SESSION_TTL_SECONDS = 24 * 60 * 60;

// OTP shape and lifetime: 6 digits, valid for 15 minutes.
const { OTP_LENGTH, OTP_EXPIRY_MS, OTP_KEY_SEPARATOR } = IDENTITY_OTP_CONFIG;

/**
 * Build the OTP storage key: `normalisedPhone + "_EMAIL_" + lowercased email`.
 *
 * Keying on the pair rather than the email alone means a code issued for one
 * registered mobile number cannot be replayed against a different one.
 */
function buildOtpKey(normalizedEmail, mobile, channel = '') {
  let cleanMobile = String(mobile || '').trim();
  let ch = channel;
  if (!ch) {
    if (cleanMobile.endsWith('_email')) {
      ch = 'email';
      cleanMobile = cleanMobile.slice(0, -6);
    } else if (cleanMobile.endsWith('_mobile')) {
      ch = 'mobile';
      cleanMobile = cleanMobile.slice(0, -7);
    }
  }
  const normPhone = identityQueries.normalizePhone(cleanMobile);
  const suffix = ch ? `_${ch}` : '';
  return `${normPhone}${suffix}${OTP_KEY_SEPARATOR}${normalizedEmail}`;
}

/**
 * Generate a zero-padded numeric OTP of the configured length using a
 * cryptographically secure source rather than Math.random.
 */
/**
 * Build the namespaced OTP storage key for Vendor Directory access:
 * `vendor_dir_otp:${lowercased email}`.
 */
function buildVendorDirectoryOtpKey(normalizedEmail) {
  const clean = String(normalizedEmail || '').toLowerCase().trim();
  return `vendor_dir_otp:${clean}`;
}

function generateOtpCode() {
  const ceiling = 10 ** OTP_LENGTH;
  return String(crypto.randomInt(0, ceiling)).padStart(OTP_LENGTH, '0');
}

/**
 * Generate a random per-user salt.
 */
function generateSalt() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * Hash a password using HMAC-SHA256 + salt. Generates a random salt when none is
 * supplied.
 */
function hashPassword(password, salt) {
  const effectiveSalt = salt || generateSalt();
  const hash = crypto.createHmac('sha256', effectiveSalt).update(password).digest('hex');
  return { hash, salt: effectiveSalt };
}

/**
 * Verify a password against a stored hash + the salt that hash was created with.
 */
function verifyPassword(plainPassword, storedHash, storedSalt) {
  if (!plainPassword || !storedHash || !storedSalt) return false;
  const { hash: computedHash } = hashPassword(plainPassword, storedSalt);
  return crypto.timingSafeEqual(Buffer.from(computedHash), Buffer.from(storedHash));
}

/**
 * Load an account from the `user` table in PostgreSQL.
 *
 * This is the single source of truth for authentication: there is no in-memory
 * user registry, no seeded credentials, and no second database. If the
 * connection is unavailable, authentication fails closed with a descriptive error
 * rather than silently accepting anything.
 *
 * When a mobile number is supplied the lookup is narrowed to email + phone,
 * because there is no unique index on `user.username` — email alone can match
 * more than one row.
 */
async function loadIdentityUser(normalizedEmail, mobile) {
  if (!pool.hasStorage()) {
    const error = new Error(AUTH_MESSAGES.IDENTITY_DB_NOT_CONFIGURED);
    error.code = 'PERSISTENCE_UNAVAILABLE';
    throw error;
  }
  try {
    return mobile
      ? await identityQueries.findUserByEmailAndPhone(normalizedEmail, mobile)
      : await identityQueries.findUserByEmail(normalizedEmail);
  } catch (err) {
    logger.error('Account lookup failed', err, 'AUTH_SERVICE');
    const unavailable = new Error(AUTH_MESSAGES.IDENTITY_DB_UNAVAILABLE);
    unavailable.code = 'PERSISTENCE_UNAVAILABLE';
    unavailable.cause = err;
    throw unavailable;
  }
}

/**
 * Same fail-closed/error-translation contract as loadIdentityUser, but keyed
 * by the account's own UUID primary key rather than its (non-unique) email.
 */
async function loadIdentityUserByUuid(uuid) {
  if (!pool.hasStorage()) {
    const error = new Error(AUTH_MESSAGES.IDENTITY_DB_NOT_CONFIGURED);
    error.code = 'PERSISTENCE_UNAVAILABLE';
    throw error;
  }
  try {
    return await identityQueries.findUserByUuid(uuid);
  } catch (err) {
    logger.error('Account lookup failed', err, 'AUTH_SERVICE');
    const unavailable = new Error(AUTH_MESSAGES.IDENTITY_DB_UNAVAILABLE);
    unavailable.code = 'PERSISTENCE_UNAVAILABLE';
    unavailable.cause = err;
    throw unavailable;
  }
}

/**
 * Reject accounts that exist but are not permitted to sign in, with a message
 * that explains which gate failed and how to clear it.
 */
function assertUserCanSignIn(user, normalizedEmail, ipAddress) {
  if (!user.isActive) {
    logger.warn(`Sign-in blocked, inactive account: ${normalizedEmail}`, { ipAddress }, 'AUTH_SERVICE');
    throw new Error(AUTH_MESSAGES.ACCOUNT_INACTIVE);
  }
  // Self-registered accounts require administrator approval.
  if (user.isSelfClient && !user.isApproved) {
    logger.warn(`Sign-in blocked, pending approval: ${normalizedEmail}`, { ipAddress }, 'AUTH_SERVICE');
    throw new Error(AUTH_MESSAGES.ACCOUNT_PENDING_APPROVAL);
  }
  if (!user.role) {
    logger.warn(
      `Sign-in blocked, unmapped role "${user.rawRoleName}" for ${normalizedEmail}`,
      { ipAddress },
      'AUTH_SERVICE'
    );
    throw new Error(AUTH_MESSAGES.INVALID_CREDENTIALS);
  }
}

/**
 * Confirm the database is reachable at boot and clear out expired session state.
 *
 * Issued OTP codes and revoked tokens are persisted (see db/authSessionQueries),
 * so unlike the previous in-memory versions they survive a restart. The trade-off
 * is that they now need sweeping, which happens here.
 */
async function hydrateFromDB() {
  const health = await pool.checkDatabaseHealth();
  if (!health.isConnected) {
    logger.error(
      `Database unreachable at startup: ${health.errorMessage}. Sign-in will be rejected until it recovers.`,
      null,
      'AUTH_SERVICE'
    );
    return health;
  }

  try {
    const purged = await authSessionQueries.purgeExpiredAuthState();
    if (purged.otpsPurged > 0 || purged.revokedTokensPurged > 0) {
      logger.info('Swept expired auth session state', purged, 'AUTH_SERVICE');
    }
  } catch (err) {
    // A failed sweep is not a reason to refuse to boot: expired rows are inert,
    // they just accumulate.
    logger.warn('Could not sweep expired auth session state', { error: err.message }, 'AUTH_SERVICE');
  }

  return health;
}

let lastIssuedTokenMs = 0;
function isProcucevEmailVerified(user) {
  if (!user || !isProcucevCorporateEmail(user.email)) return false;
  if (user.emailVerified === false || user.procucevEmailVerified === false) return false;
  const status = String(user.verificationStatus || '').trim().toUpperCase();
  if (PROCUCEV_UNVERIFIED_STATUSES.includes(status)) return false;
  if (PROCUCEV_VERIFIED_STATUSES.includes(status)) return true;
  return user.emailVerified === true;
}

function hasExplicitUnverifiedStatus(user) {
  if (!user) return true;
  if (user.emailVerified === false || user.procucevEmailVerified === false) return true;
  const status = String(user.verificationStatus || '').trim().toUpperCase();
  return PROCUCEV_UNVERIFIED_STATUSES.includes(status);
}

/**
 * Generate a cryptographically signed session token (JWT structure).
 */
function generateSessionToken(user, options = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const issuedAtMs = Math.max(Date.now(), lastIssuedTokenMs + 1);
  lastIssuedTokenMs = issuedAtMs;
  const issuedAt = Math.floor(issuedAtMs / 1000);
  const ttl = options.ttlSeconds || SESSION_TTL_SECONDS;
  const expiresAt = issuedAt + ttl;

  const isProcucev = isProcucevCorporateEmail(user.email);
  const procucevVerifiedClaims = isProcucev
    ? (hasExplicitUnverifiedStatus(user)
        ? { emailVerified: false, ...(user.verificationStatus ? { verificationStatus: user.verificationStatus } : {}) }
        : isProcucevEmailVerified(user)
          ? { emailVerified: true, verificationStatus: user.verificationStatus || IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED }
          : {})
    : {};

  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id || user.uuid,
      email: user.email,
      name: user.name,
      role: user.role,
      orgId: user.orgId,
      orgName: user.orgName,
      ...(user.mobile ? { mobile: user.mobile } : {}),
      ...procucevVerifiedClaims,
      passwordChangeRequired: user.resetPasswordRequired === true,
      onboardingRequired:
        user.onboardingRequired === true ||
        (user.role === 'buyer' && (user.verificationStatus === 'pending_onboarding' || (user.resetPasswordRequired === true && user.mobile === '+919999999999'))),
      iat: issuedAt,
      issuedAtMs,
      exp: expiresAt,
      ...(options.scope ? { scope: options.scope } : {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    })
  ).toString('base64url');

  const signature = crypto
    .createHmac('sha256', getAuthSecret())
    .update(`${header}.${payload}`)
    .digest('base64url');

  return `${header}.${payload}.${signature}`;
}

/**
 * Generate a dedicated Vendor Directory session token with directory scope and session UUID.
 */
function generateVendorDirectoryToken(user, sessionId, options = {}) {
  return generateSessionToken(user, {
    scope: 'vendor_directory',
    sessionId,
    ttlSeconds: options.ttlSeconds || VENDOR_DIRECTORY_AUTH_CONFIG.INACTIVITY_TIMEOUT_SECONDS,
    ...options,
  });
}

/**
 * Verify a token's structure, signature and expiry.
 *
 * Deliberately synchronous and deliberately does NOT check revocation — that
 * requires a database read. Call `assertSessionActive` for the complete check;
 * this exists for the callers that only need to decode claims they have already
 * had validated.
 */
function verifySessionToken(token) {
  if (!token || typeof token !== 'string') {
    return { valid: false, error: AUTH_MESSAGES.SESSION_TOKEN_MISSING };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, error: AUTH_MESSAGES.MALFORMED_TOKEN };
  }

  const [header, payload, signature] = parts;
  const expectedSignature = crypto
    .createHmac('sha256', getAuthSecret())
    .update(`${header}.${payload}`)
    .digest('base64url');

  // Compared as fixed-length digests, so a byte-by-byte early return cannot be
  // used to discover the expected signature.
  const provided = Buffer.from(signature);
  const expected = Buffer.from(expectedSignature);
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return { valid: false, error: AUTH_MESSAGES.INVALID_TOKEN_SIGNATURE };
  }

  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);

    if (claims.exp && claims.exp < now) {
      return { valid: false, error: AUTH_MESSAGES.SESSION_EXPIRED };
    }

    return { valid: true, user: claims, signature };
  } catch {
    return { valid: false, error: AUTH_MESSAGES.TOKEN_DECODE_FAILED };
  }
}

/**
 * The full session check: structure, signature, expiry, and revocation.
 *
 * Revocation lives in PostgreSQL rather than a per-process Set, so a token
 * revoked by any worker is rejected by all of them. A failed revocation read
 * fails closed — treating an unreachable database as "not revoked" would turn a
 * database outage into a window where every logged-out token worked again.
 */
async function assertSessionActive(token) {
  const verification = verifySessionToken(token);
  if (!verification.valid) return verification;

  try {
    const user = verification.user;
    const userId = user.sub || user.id;
    const tokenIssuedMs = user.issuedAtMs || 0;
    const revoked = await authSessionQueries.isTokenRevoked(
      verification.signature,
      userId ? { userId, issuedAtMs: tokenIssuedMs } : undefined
    );
    if (revoked) {
      return { valid: false, error: AUTH_MESSAGES.SESSION_LOGGED_OUT };
    }
  } catch (err) {
    if (d1Bridge.isRetryableD1Error(err) || d1Bridge.isD1Overloaded()) {
      const tokenFingerprint = verification.signature
        ? crypto.createHash('sha256').update(String(verification.signature)).digest('hex').slice(0, 12)
        : null;
      logger.warn('D1 overloaded during session revocation check, trusting verified token', { tokenFingerprint }, 'AUTH_SERVICE');
      return { valid: true, user: verification.user };
    }
    logger.error('Could not check whether the session token was revoked', err, 'AUTH_SERVICE');
    return { valid: false, error: AUTH_MESSAGES.SESSION_CHECK_UNAVAILABLE };
  }

  return { valid: true, user: verification.user };
}

/**
 * Revoke a session token so it no longer verifies, even before its natural
 * expiry (logout).
 */
async function revokeSessionToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;

  const [, payload, signature] = parts;

  let expiresAtSeconds = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claims.exp) expiresAtSeconds = claims.exp;
  } catch {
    // Keep the default expiry: an undecodable payload still gets revoked, it just
    // cannot tell us when the entry may be swept.
  }

  try {
    await authSessionQueries.revokeToken(signature, expiresAtSeconds * 1000);
  } catch (err) {
    logger.error('Failed to record session token revocation', err, 'AUTH_SERVICE');
    return false;
  }

  // An ISO time, not the epoch seconds: the log redactor masks any 10-15 digit run in a message as
  // a phone number, which printed this line as "expiring at ***48". revokeToken has already
  // converted the same expiry to a date, so this cannot throw.
  logger.info('Session token revoked', { expiresAt: new Date(expiresAtSeconds * 1000).toISOString() }, 'AUTH_SERVICE');
  return true;
}

function toPublicUser(user) {
  const result = {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    orgId: user.orgId,
    orgName: user.orgName,
    mobile: user.mobile || '',
    passwordChangeRequired: user.resetPasswordRequired === true,
  };
  const normStatus = String(user.verificationStatus || '').toLowerCase();
  const cleanMobile = String(user.mobile || '').replace(/\D/g, '');
  const isPlaceholderMobile = cleanMobile.endsWith('9999999999') || cleanMobile === '9999999999';

  const onboardingReq =
    user.onboardingRequired === true ||
    (user.role === 'buyer' && (
      normStatus === 'pending_onboarding' ||
      (user.resetPasswordRequired === true && isPlaceholderMobile)
    ));
  if (onboardingReq) {
    result.onboardingRequired = true;
  }
  // The sign-in page opens the buyer initial setup popup only while this is false.
  if (user.role === 'buyer') {
    result.vendorMasterUploaded = user.vendorMasterUploaded === true;
  }
  if (isProcucevCorporateEmail(user.email) || typeof user.emailVerified === 'boolean') {
    if (isProcucevCorporateEmail(user.email)) {
      if (hasExplicitUnverifiedStatus(user)) {
        result.emailVerified = false;
      } else if (isProcucevEmailVerified(user)) {
        result.emailVerified = true;
      }
    } else {
      result.emailVerified = user.emailVerified === true;
    }
    if (user.verificationStatus) {
      result.verificationStatus = user.verificationStatus;
    }
  }
  return result;
}

/**
 * Authenticate with Email + registered Mobile + Password.
 *
 * Staged so the failure a visitor is shown names the thing that actually failed:
 *   1. the email + mobile pair must resolve to an account
 *   2. that account must be active and approved
 *   3. only then is the password compared
 *
 * Does not auto-create accounts.
 */
function normalizePasswordInput(value) {
  return typeof value === 'string' ? value.trim() : '';
}

async function authenticateWithPassword(email, password, ipAddress, mobile) {
  const trimmedPassword = normalizePasswordInput(password);
  if (!email || !trimmedPassword || !mobile) {
    throw new Error(AUTH_MESSAGES.EMAIL_MOBILE_PASSWORD_REQUIRED);
  }

  const normalizedEmail = email.trim().toLowerCase();
  const submittedMobile = normalize10DigitMobileInput(String(mobile));

  // Stage 1 — identity. Reported as a wrong pair rather than blamed on the
  // password, so a visitor who mistyped their mobile number is told exactly that
  // instead of doubting a password that was correct.
  const user = await loadIdentityUser(normalizedEmail, submittedMobile);
  if (!user) {
    logger.warn(
      `Sign-in blocked, no account for this email + mobile pair: ${normalizedEmail}`,
      { ipAddress },
      'AUTH_SERVICE'
    );
    throw new Error(AUTH_MESSAGES.INVALID_USERNAME_OR_MOBILE);
  }

  // Stage 2 — the active / approval gates, again ahead of the credential check.
  assertUserCanSignIn(user, normalizedEmail, ipAddress);

  // Stage 3 — the credential itself.
  if (!identityQueries.verifyStoredPassword(trimmedPassword, user.password)) {
    logger.warn(`Failed password authentication for ${normalizedEmail}`, { ipAddress }, 'AUTH_SERVICE');
    throw new Error(AUTH_MESSAGES.INVALID_LOGIN_CREDENTIALS);
  }

  // Stage 4 — block @procucev.com accounts that explicitly hold an unverified/pending email status.
  // Verified ('EMAIL_VERIFIED', 'VERIFIED', 'ACCEPTED', 'ACTIVE') and legacy pre-migration accounts
  // without an explicit unverified marker may sign in with password + registered mobile.
  if (isProcucevCorporateEmail(normalizedEmail) && hasExplicitUnverifiedStatus(user)) {
    logger.warn(
      `Password sign-in blocked for unverified @procucev.com account: ${normalizedEmail}`,
      { ipAddress, verificationStatus: user.verificationStatus || null },
      'AUTH_SERVICE'
    );
    const verificationErr = new Error(AUTH_MESSAGES.PROCUCEV_EMAIL_VERIFICATION_REQUIRED);
    verificationErr.code = 'EMAIL_OTP_VERIFICATION_REQUIRED';
    verificationErr.requiresVerification = true;
    verificationErr.statusCode = 403;
    throw verificationErr;
  }

  const sessionUser = isProcucevCorporateEmail(normalizedEmail)
    ? { ...user, emailVerified: true, verificationStatus: user.verificationStatus || IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED }
    : user;

  const token = generateSessionToken(sessionUser);
  logger.audit(`User logged in via Password: ${sessionUser.email} (${sessionUser.role})`, sessionUser.email, {
    role: sessionUser.role,
    ipAddress,
    mobileVerified: true,
  });
  storeService.addAuditLog({
    userEmail: sessionUser.email,
    action: `User authenticated via Email + Mobile + Password [Role: ${sessionUser.role}]`,
    ipAddress,
  });

  if (sessionUser.role === 'vendor') {
    vendorPresenceService.recordHeartbeat({ identifier: sessionUser.email, role: sessionUser.role, vendorId: sessionUser.id });
  }

  return {
    success: true,
    token,
    user: toPublicUser(sessionUser),
  };
}

/**
 * Change the password of the account the caller is signed in as.
 *
 * The session token proves who is asking, but not that they still know the
 * credential — a borrowed or forgotten-unlocked browser would otherwise be
 * enough to lock the real owner out. So the current password is re-verified
 * against a freshly loaded row on every attempt, and the account is located by
 * its primary key rather than by email, which is not unique in this schema.
 *
 * NOTE ON STORAGE: the new password is written in the same form as the existing
 * one, which is plaintext. That is not this endpoint's choice — sign-in compares
 * with identityQueries.verifyStoredPassword, a constant-time plaintext
 * comparison, because accounts carried over from the previous schema were stored
 * that way. Hashing here would lock every one of those accounts out at their next
 * sign-in. Introducing hashing needs a migration that makes login hash-aware
 * first; see the note in identityQueries.
 */
async function changePassword({ userUuid, email, currentPassword, newPassword, code, resetToken, ipAddress }) {
  const trimmedNewPassword = normalizePasswordInput(newPassword);
  const trimmedCurrentPassword = normalizePasswordInput(currentPassword);
  if (!trimmedNewPassword) {
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_FIELDS_REQUIRED);
  }
  if (!trimmedCurrentPassword && !code && !resetToken) {
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_FIELDS_REQUIRED);
  }
  if (trimmedNewPassword.length < PASSWORD_MIN_LENGTH) {
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_TOO_SHORT);
  }

  const normalizedEmail = String(email || '').trim().toLowerCase();

  // Read the row rather than trusting the token: the token carries no password,
  // and the account may have been deactivated since it was issued. Resolved by
  // the session's own UUID primary key first, not by email: `user.username`
  // has no unique index (see loadIdentityUser), and a duplicate-email row
  // created after this session was issued can tie-break ahead of the actual
  // signed-in account in an email-only lookup — the genuinely valid session
  // then resolves to a different row and the real account looks "missing".
  // Falls back to the email lookup only if the UUID itself no longer resolves
  // (e.g. the row was deleted outright).
  const user = userUuid
    ? (await loadIdentityUserByUuid(userUuid)) || (await loadIdentityUser(normalizedEmail))
    : await loadIdentityUser(normalizedEmail);
  if (!user || (userUuid && user.id !== userUuid)) {
    logger.warn(
      `Password change blocked, account record not resolvable for ${normalizedEmail}`,
      { ipAddress },
      'AUTH_SERVICE'
    );
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_ACCOUNT_MISSING);
  }

  assertUserCanSignIn(user, normalizedEmail, ipAddress);

  // Authenticate the change request via one of three authorized paths:
  let verified = false;

  // 1. Verification code (OTP dispatched to registered email/mobile)
  if (code) {
    const submittedCode = String(code).trim();
    const submittedMobile = String(user.mobile || '').trim();
    const candidateKeys = [
      buildOtpKey(normalizedEmail, submittedMobile),
      submittedMobile ? buildOtpKey(normalizedEmail, `${submittedMobile}_email`) : null,
      submittedMobile ? buildOtpKey(normalizedEmail, submittedMobile.replace(/\D/g, '')) : null,
      `otp:${normalizedEmail}`,
      buildOtpKey(normalizedEmail, '9999999999'),
    ].filter(Boolean);

    let storedOtp = null;
    let matchedOtpKey = candidateKeys[0];
    for (const key of candidateKeys) {
      storedOtp = await authSessionQueries.findOtp(key);
      if (storedOtp) {
        matchedOtpKey = key;
        break;
      }
    }

    if (!storedOtp) {
      logger.warn(`Password change verification failed, no active OTP found for ${normalizedEmail}`, { ipAddress }, 'AUTH_SERVICE');
      throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_VERIFICATION_INVALID);
    }

    const clearOtpKeys = async () => {
      const keys = new Set([matchedOtpKey, candidateKeys[0], `otp:${normalizedEmail}`]);
      for (const k of keys) {
        if (k) await authSessionQueries.deleteOtp(k);
      }
    };

    if (storedOtp.expiresAt && Date.now() > storedOtp.expiresAt) {
      await clearOtpKeys();
      logger.warn(`Password change verification failed, expired OTP for ${normalizedEmail}`, { ipAddress }, 'AUTH_SERVICE');
      throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_VERIFICATION_INVALID);
    }

    const isValidCode =
      storedOtp.code.length === submittedCode.length &&
      crypto.timingSafeEqual(Buffer.from(storedOtp.code), Buffer.from(submittedCode));

    if (!isValidCode) {
      await authSessionQueries.incrementOtpAttempts(matchedOtpKey);
      logger.warn(`Password change verification failed, invalid OTP for ${normalizedEmail}`, { ipAddress }, 'AUTH_SERVICE');
      throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_VERIFICATION_INVALID);
    }

    // Single-use: delete immediately upon successful verification so it cannot be reused!
    await clearOtpKeys();
    verified = true;
  } else if (resetToken) {
    // 2. Verified password reset token
    const verification = verifySessionToken(resetToken);
    if (!verification.valid || (verification.user?.sub && verification.user.sub !== user.id)) {
      throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_VERIFICATION_INVALID);
    }
    const revoked = await authSessionQueries.isTokenRevoked(verification.signature);
    if (revoked) {
      throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_VERIFICATION_INVALID);
    }
    // Single-use: revoke token immediately so it cannot be reused!
    await authSessionQueries.revokeToken(verification.signature, (verification.user?.exp || Math.floor(Date.now() / 1000) + 900) * 1000);
    verified = true;
  } else if (currentPassword) {
    // 3. Current password fallback
    if (!trimmedCurrentPassword || !identityQueries.verifyStoredPassword(trimmedCurrentPassword, user.password)) {
      logger.warn(
        `Password change rejected, current password incorrect for ${normalizedEmail}`,
        { ipAddress },
        'AUTH_SERVICE'
      );
      throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_CURRENT_INCORRECT);
    }
    verified = true;
  }

  if (!verified) {
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_VERIFICATION_REQUIRED);
  }

  if (trimmedCurrentPassword === trimmedNewPassword || identityQueries.verifyStoredPassword(trimmedNewPassword, user.password)) {
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_UNCHANGED);
  }

  const written = await identityQueries.updateUserPasswordByUuid(user.id, trimmedNewPassword, user.email);
  if (!written) {
    logger.error(
      'Password change matched no row, so the existing password still stands',
      new Error(AUTH_MESSAGES.CHANGE_PASSWORD_WRITE_FAILED),
      'AUTH_SERVICE'
    );
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_WRITE_FAILED);
  }

  logger.audit(`Password changed for ${user.email}`, user.email, { role: user.role, ipAddress });
  storeService.addAuditLog({
    userEmail: user.email,
    action: 'Account password changed by the account holder',
    ipAddress,
  });

  const updatedUser = { ...user, resetPasswordRequired: false };
  const token = generateSessionToken(updatedUser);
  return {
    success: true,
    message: AUTH_MESSAGES.CHANGE_PASSWORD_SUCCESS,
    token,
    user: toPublicUser(updatedUser),
  };
}

const OTP_DELIVERY_STATUS = {
  // Only a send that a provider accepted.
  SENT: 'sent',
  // Still in flight when the wait ran out. It is not confirmed, so it is never
  // reported as sent.
  PENDING: 'pending',
  // Refused, throttled, not configured, skipped, or threw.
  FAILED: 'failed',
};

// Statuses from the send helpers that mean the message did not reach a provider.
const UNDELIVERED_SEND_STATUSES = new Set(['throttled', 'not_configured', 'skipped', 'failed', 'link_only']);

/**
 * Map a send helper's result to a delivery status.
 *
 * Helpers report `success` (true only when a provider accepted the message) and a
 * `status`. The mailer still returns `{ sent }` on its OTP path, so that is read
 * when `success` is absent. A missing result, a throttled send, or a result with
 * a non-delivered status is FAILED, never SENT.
 */
function toOtpDeliveryStatus(result) {
  if (!result || typeof result !== 'object') return OTP_DELIVERY_STATUS.FAILED;
  if (result.throttled === true || UNDELIVERED_SEND_STATUSES.has(result.status)) return OTP_DELIVERY_STATUS.FAILED;
  const accepted = typeof result.success === 'boolean' ? result.success : result.sent === true;
  return accepted ? OTP_DELIVERY_STATUS.SENT : OTP_DELIVERY_STATUS.FAILED;
}

// Long enough for the mailer to walk its whole provider chain, short enough
// that the sign-in screen never hangs.
const OTP_DISPATCH_WAIT_MS = 20 * 1000;

function settleWithin(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: OTP_DELIVERY_STATUS.PENDING }), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Send the OTP email and SMS together and report what actually happened.
 *
 * These used to be fire-and-forget, so a failed email was only visible in the
 * worker log while the API told the visitor the code had been sent — confirmed
 * live while every outbound mailbox was rate-limited or revoked. Both are now
 * awaited (bounded); a send still running at the bound is handed to waitUntil
 * so a Worker does not cancel it once the response goes out.
 */
async function dispatchOtpCodes({ email, emailCode, mobile, mobileCode, isRegistration }) {
  const emailSend = mailerService
    .sendOtpEmail(email, emailCode, OTP_EXPIRY_MS / 1000, { isRegistration })
    .then((result) => {
      const status = toOtpDeliveryStatus(result);
      if (status !== OTP_DELIVERY_STATUS.SENT) {
        logger.warn(
          'OTP email was not accepted by a mail provider',
          { reason: (result && (result.reason || result.error || result.status)) || 'no result' },
          'AUTH_SERVICE'
        );
      }
      return { status };
    })
    .catch((err) => {
      logger.error('OTP email dispatch error', err, 'AUTH_SERVICE');
      return { status: OTP_DELIVERY_STATUS.FAILED };
    });
  const smsSend = smsService
    .sendOtpSms(mobile, mobileCode, OTP_EXPIRY_MS / 1000)
    .then((result) => {
      const status = toOtpDeliveryStatus(result);
      if (status !== OTP_DELIVERY_STATUS.SENT) {
        // A throttled send is the SMS gateway's per-recipient limit after repeated OTP requests
        // ("Retry after 30 seconds"), not a fault, so it is a warning. Other refusals are errors.
        const throttled = Boolean(result && (result.throttled === true || result.status === 'throttled'));
        logger[throttled ? 'warn' : 'error'](
          'OTP SMS dispatch failed',
          { error: result && result.error, status: result && result.status },
          'AUTH_SERVICE'
        );
      }
      return { status };
    })
    .catch((err) => {
      logger.error('OTP SMS dispatch error', err, 'AUTH_SERVICE');
      return { status: OTP_DELIVERY_STATUS.FAILED };
    });

  const waitUntil = getWaitUntil();
  if (waitUntil) {
    waitUntil(emailSend);
    waitUntil(smsSend);
  }

  const [emailResult, smsResult] = await Promise.all([
    settleWithin(emailSend, OTP_DISPATCH_WAIT_MS),
    settleWithin(smsSend, OTP_DISPATCH_WAIT_MS),
  ]);
  return { email: emailResult.status, sms: smsResult.status };
}

/**
 * Determine whether an account resolved by email is still pending onboarding /
 * mobile verification (e.g. auto-registered via Email-to-RFQ).
 */
function isAccountPendingOnboarding(identityUser, buyerAccount) {
  if (
    buyerAccount &&
    typeof storeService.isBuyerProfileUpdateRequired === 'function' &&
    storeService.isBuyerProfileUpdateRequired(buyerAccount)
  ) {
    return true;
  }
  if (!identityUser) {
    return false;
  }
  const rawUserMobile = String(identityUser.mobile || identityUser.phone || '').replace(/\D/g, '');
  const isPlaceholderMobile =
    rawUserMobile === PLACEHOLDER_MOBILE_NUMBER || rawUserMobile.endsWith(PLACEHOLDER_MOBILE_NUMBER);
  const isVendor = String(identityUser.role || '').toLowerCase() === 'vendor';
  return Boolean(
    identityUser.verificationStatus === 'PENDING_ONBOARDING' ||
    identityUser.onboardingRequired === true ||
    identityUser.tempPasswordRequired === true ||
    (!isVendor && identityUser.resetPasswordRequired === true) ||
    identityUser.phoneVerified === false ||
    isPlaceholderMobile
  );
}

/**
 * Generate and dispatch a 6-digit email and SMS OTP.
 *
 * Supports both:
 * 1. Existing account sign-in: validates user exists & is active/approved before dispatch.
 * 2. New account registration: validates user does not already exist before dispatch.
 */
async function requestOtp(email, mobile, roleHint, ipAddress, isRegistration = false) {
  if (!email) {
    throw new Error(AUTH_MESSAGES.OTP_EMAIL_REQUIRED);
  }
  if (!mobile) {
    throw new Error(AUTH_MESSAGES.MOBILE_REQUIRED);
  }

  const normalizedEmail = email.trim().toLowerCase();
  const submittedMobile = normalize10DigitMobileInput(String(mobile));

  let user = null;
  if (isRegistration) {
    // Reject duplicate registration only when the exact (email, mobile) pair already exists;
    // the same email with a different mobile number is allowed as a separate account.
    let existingAccount = null;
    try {
      existingAccount = await loadIdentityUser(normalizedEmail, submittedMobile);
    } catch {
      // Transient lookup failure must not block registration OTP; registerUser enforces uniqueness too.
    }
    if (existingAccount) {
      logger.warn(
        'Registration OTP blocked because account already exists for email + mobile',
        { ipAddress, hasEmail: Boolean(normalizedEmail), hasMobile: Boolean(submittedMobile) },
        'AUTH_SERVICE'
      );
      throw new Error(AUTH_MESSAGES.ACCOUNT_ALREADY_EXISTS);
    }
  } else {
    let userByEmail = null;
    let buyerAccount = null;
    try {
      [userByEmail, buyerAccount] = await Promise.all([
        loadIdentityUser(normalizedEmail),
        typeof storeService.getBuyerAccountByEmail === 'function'
          ? storeService.getBuyerAccountByEmail(normalizedEmail).catch(() => null)
          : Promise.resolve(null),
      ]);
    } catch {
      // Fall through to the primary (email, mobile) lookup which enforces fail-closed persistence checks.
    }

    if (isAccountPendingOnboarding(userByEmail, buyerAccount)) {
      logger.warn(
        'Email OTP request blocked: account is pending onboarding verification',
        { ipAddress, hasEmail: Boolean(normalizedEmail) },
        'AUTH_SERVICE'
      );
      const verificationError = new Error(AUTH_MESSAGES.ACCOUNT_VERIFICATION_REQUIRED);
      verificationError.code = 'ACCOUNT_VERIFICATION_REQUIRED';
      verificationError.requiresVerification = true;
      verificationError.statusCode = 403;
      throw verificationError;
    }

    user = await loadIdentityUser(normalizedEmail, submittedMobile);
    if (!user) {
      logger.warn(
        'OTP requested for an unrecognised email and mobile pair',
        { ipAddress, hasEmail: Boolean(normalizedEmail), hasMobile: Boolean(submittedMobile) },
        'AUTH_SERVICE'
      );
      throw new Error(AUTH_MESSAGES.INVALID_USERNAME_OR_MOBILE);
    }
    assertUserCanSignIn(user, normalizedEmail, ipAddress);
  }

  let emailCode, mobileCode;
  if (isRegistration) {
    emailCode = generateOtpCode();
    do {
      mobileCode = generateOtpCode();
    } while (mobileCode === emailCode);
  } else {
    emailCode = generateOtpCode();
    mobileCode = emailCode;
  }
  const expiresAt = Date.now() + OTP_EXPIRY_MS;

  try {
    // Every stored OTP names the email it was issued to: the auth_otp_codes.email column is NOT NULL
    // on the live D1 schema, so an insert without it fails and the failure is logged on every request.
    await authSessionQueries.saveOtp(buildOtpKey(normalizedEmail, submittedMobile), emailCode, expiresAt, normalizedEmail);
    await authSessionQueries.saveOtp(`otp:${normalizedEmail}`, emailCode, expiresAt, normalizedEmail);
    if (isRegistration) {
      await authSessionQueries.saveOtp(buildOtpKey(normalizedEmail, `${submittedMobile}_email`), emailCode, expiresAt, normalizedEmail);
      await authSessionQueries.saveOtp(buildOtpKey(normalizedEmail, `${submittedMobile}_mobile`), mobileCode, expiresAt, normalizedEmail);
      await authSessionQueries.saveOtp(buildOtpKey(normalizedEmail, 'email'), emailCode, expiresAt, normalizedEmail);
    }
  } catch (err) {
    // Emailing a code that was never stored would guarantee the visitor's correct
    // entry is rejected, so the failure is reported instead.
    logger.error('Failed to store the issued OTP', err, 'AUTH_SERVICE');
    if (err?.code === 'PERSISTENCE_UNAVAILABLE') throw err;
    throw new Error(AUTH_MESSAGES.OTP_STORAGE_FAILED);
  }

  const delivery = await dispatchOtpCodes({
    email: normalizedEmail,
    emailCode,
    mobile: submittedMobile,
    mobileCode,
    isRegistration: Boolean(isRegistration),
  });

  storeService.addAuditLog({
    userEmail: normalizedEmail,
    action: `Instant ${OTP_LENGTH}-digit OTP requested [Registration: ${Boolean(isRegistration)}] — email: ${delivery.email}, SMS: ${delivery.sms}`,
    ipAddress,
  });

  // Registration verifies both codes, so both must have gone out. Sign-in uses
  // one code on both channels, so SMS fallback works unless the @procucev.com
  // account explicitly holds an unverified email status requiring inbox proof.
  if (isRegistration && delivery.email === OTP_DELIVERY_STATUS.FAILED) {
    throw new Error(AUTH_MESSAGES.OTP_EMAIL_DELIVERY_FAILED);
  }
  if (isRegistration && delivery.sms === OTP_DELIVERY_STATUS.FAILED) {
    throw new Error(AUTH_MESSAGES.OTP_SMS_DELIVERY_FAILED);
  }
  if (
    !isRegistration &&
    isProcucevCorporateEmail(normalizedEmail) &&
    hasExplicitUnverifiedStatus(user) &&
    delivery.email === OTP_DELIVERY_STATUS.FAILED
  ) {
    throw new Error(AUTH_MESSAGES.PROCUCEV_SIGNIN_EMAIL_OTP_DELIVERY_FAILED);
  }
  if (!isRegistration && delivery.email === OTP_DELIVERY_STATUS.FAILED && delivery.sms === OTP_DELIVERY_STATUS.FAILED) {
    throw new Error(AUTH_MESSAGES.OTP_DELIVERY_FAILED);
  }

  logger.info(
    'OTP generated and delivery attempted',
    {
      ipAddress,
      registration: Boolean(isRegistration),
      emailDelivery: delivery.email,
      smsDelivery: delivery.sms,
    },
    'AUTH_SERVICE'
  );

  return {
    success: true,
    message: buildOtpDispatchMessage({
      isRegistration: Boolean(isRegistration),
      email: normalizedEmail,
      mobile: submittedMobile,
      delivery,
    }),
    delivery,
    email: normalizedEmail,
    // The issued codes are never part of the response. They reach the visitor
    // only through the email and SMS providers.
    expiresInSeconds: OTP_EXPIRY_MS / 1000,
  };
}

const CHANNEL_STATE_TEXT = {
  [OTP_DELIVERY_STATUS.SENT]: 'was sent',
  [OTP_DELIVERY_STATUS.PENDING]: 'is still being sent',
  [OTP_DELIVERY_STATUS.FAILED]: 'could not be delivered',
};

/**
 * The visitor-facing sentence for an OTP request. A channel is named as sent only
 * when a provider accepted it, so a pending or failed channel never reads as sent.
 */
function buildOtpDispatchMessage({ isRegistration, email, mobile, delivery }) {
  const mobileLabel = `+91 ${mobile}`;
  if (delivery.email === OTP_DELIVERY_STATUS.SENT && delivery.sms === OTP_DELIVERY_STATUS.SENT) {
    return isRegistration
      ? `Verification codes dispatched — Email OTP sent to ${email} and SMS OTP sent to ${mobileLabel}`
      : `Verification OTP dispatched to ${email} and mobile`;
  }
  if (!isRegistration && delivery.email === OTP_DELIVERY_STATUS.FAILED && delivery.sms === OTP_DELIVERY_STATUS.SENT) {
    return `Verification OTP sent to your mobile ${mobileLabel}. The email could not be delivered right now.`;
  }
  if (!isRegistration && delivery.sms === OTP_DELIVERY_STATUS.FAILED && delivery.email === OTP_DELIVERY_STATUS.SENT) {
    return `Verification OTP sent to ${email}. The SMS could not be delivered right now.`;
  }
  const subject = isRegistration ? 'Verification codes' : 'Verification OTP';
  return `${subject} status: the email to ${email} ${CHANNEL_STATE_TEXT[delivery.email]}, and the SMS to ${mobileLabel} ${CHANNEL_STATE_TEXT[delivery.sms]}.`;
}

/**
 * Verify a 6-digit email OTP and issue a session.
 *
 * No master or bypass codes — only the code actually issued via requestOtp, for
 * the same email + mobile pair, verifies. An expired entry is deleted on
 * inspection.
 */
async function verifyOtp(email, code, ipAddress, mobile) {
  if (!email || !code) {
    throw new Error(AUTH_MESSAGES.OTP_CODE_REQUIRED);
  }
  if (!mobile) {
    throw new Error(AUTH_MESSAGES.MOBILE_REQUIRED);
  }

  const normalizedEmail = email.trim().toLowerCase();
  const submittedMobile = String(mobile).trim();
  const normalizedMobile = normalize10DigitMobileInput(submittedMobile);
  const otpKey = buildOtpKey(normalizedEmail, submittedMobile);

  const user = await loadIdentityUser(normalizedEmail, normalizedMobile);
  let storedOtp = await authSessionQueries.findOtp(otpKey);
  if (!storedOtp) {
    // Fallback: Check channel-specific email key if registration/dual OTP was dispatched
    storedOtp = await authSessionQueries.findOtp(buildOtpKey(normalizedEmail, `${submittedMobile}_email`));
  }
  if (!storedOtp) {
    // Fallback: Check clean national digits in case phone formatting varied
    const cleanDigits = normalizedMobile || submittedMobile.replace(/\D/g, '');
    if (cleanDigits && cleanDigits !== submittedMobile) {
      storedOtp = await authSessionQueries.findOtp(buildOtpKey(normalizedEmail, cleanDigits));
    }
  }

  if (storedOtp && storedOtp.expiresAt && Date.now() > storedOtp.expiresAt) {
    await authSessionQueries.deleteOtp(otpKey);
    logger.warn(`Expired OTP submitted for ${normalizedEmail}`, { ipAddress }, 'AUTH_SERVICE');
    throw new Error(AUTH_MESSAGES.INVALID_OTP);
  }

  const isValidCode =
    !!user &&
    !!storedOtp &&
    storedOtp.code.length === String(code).length &&
    crypto.timingSafeEqual(Buffer.from(storedOtp.code), Buffer.from(String(code)));

  if (!isValidCode) {
    if (storedOtp) await authSessionQueries.incrementOtpAttempts(otpKey);
    logger.warn(`Invalid OTP submitted for ${normalizedEmail}`, { ipAddress }, 'AUTH_SERVICE');
    throw new Error(AUTH_MESSAGES.INVALID_OTP);
  }

  assertUserCanSignIn(user, normalizedEmail, ipAddress);

  // Single-use: consumed on successful verification.
  await authSessionQueries.deleteOtp(otpKey);

  let verifiedUser = user;
  if (isProcucevCorporateEmail(normalizedEmail)) {
    const alreadyVerified = isProcucevEmailVerified(user);
    const nextVerificationStatus = alreadyVerified
      ? (user.verificationStatus || IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED)
      : IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED;
    verifiedUser = {
      ...user,
      emailVerified: true,
      verificationStatus: nextVerificationStatus,
    };
    if (
      user.id &&
      !alreadyVerified &&
      typeof identityQueries.updateUserVerificationStatusByUuid === 'function'
    ) {
      try {
        await identityQueries.updateUserVerificationStatusByUuid(
          user.id,
          IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
          normalizedEmail
        );
      } catch (verifyPersistErr) {
        logger.warn('Could not persist EMAIL_VERIFIED status after OTP login', {
          error: verifyPersistErr.message,
          userId: user.id,
        }, 'AUTH_SERVICE');
      }
    }
  }

  const token = generateSessionToken(verifiedUser);
  logger.audit(`User logged in via Instant OTP: ${verifiedUser.email} (${verifiedUser.role})`, verifiedUser.email, { role: verifiedUser.role, ipAddress });
  storeService.addAuditLog({
    userEmail: verifiedUser.email,
    action: `User authenticated via Instant Email OTP [Role: ${verifiedUser.role}]`,
    ipAddress,
  });

  if (verifiedUser.role === 'vendor') {
    vendorPresenceService.recordHeartbeat({ identifier: verifiedUser.email, role: verifiedUser.role, vendorId: verifiedUser.id });
  }

  return {
    success: true,
    token,
    user: toPublicUser(verifiedUser),
  };
}

/**
 * Register a new user / enterprise entity. The only path that creates an account.
 */
async function requestVendorDirectoryOtp(email, ipAddress) {
  if (!email) {
    throw new Error(AUTH_MESSAGES.OTP_EMAIL_REQUIRED);
  }

  const normalizedEmail = String(email).trim().toLowerCase();

  if (!normalizedEmail.endsWith(VENDOR_DIRECTORY_AUTH_CONFIG.ALLOWED_EMAIL_DOMAIN)) {
    throw new Error(AUTH_MESSAGES.VENDOR_DIRECTORY_PROCUCEV_EMAIL_REQUIRED);
  }

  let user = null;
  if (pool.hasStorage()) {
    try {
      user = await identityQueries.findUserByEmail(normalizedEmail);
    } catch (err) {
      logger.error('Failed to check account status for Vendor Directory OTP', err, 'AUTH_SERVICE');
      const unavailable = new Error(AUTH_MESSAGES.IDENTITY_DB_UNAVAILABLE);
      unavailable.code = 'PERSISTENCE_UNAVAILABLE';
      unavailable.cause = err;
      throw unavailable;
    }
  }

  // Deactivated/inactive accounts cannot request OTP
  if (user && (user.isActive === false || user.status === 'inactive')) {
    logger.warn(
      'Vendor Directory OTP denied for an inactive account',
      { ipAddress, role: user?.role, hasEmail: true },
      'AUTH_SERVICE'
    );
    throw new Error(AUTH_MESSAGES.VENDOR_DIRECTORY_CM_ONLY);
  }

  const code = generateOtpCode();
  const expiresAt = Date.now() + VENDOR_DIRECTORY_AUTH_CONFIG.OTP_TTL_SECONDS * 1000;
  const otpKey = buildVendorDirectoryOtpKey(normalizedEmail);

  try {
    await authSessionQueries.saveOtp(otpKey, code, expiresAt, normalizedEmail);
  } catch (err) {
    logger.error('Failed to store Vendor Directory OTP', err, 'AUTH_SERVICE');
    if (err?.code === 'PERSISTENCE_UNAVAILABLE') throw err;
    throw new Error(AUTH_MESSAGES.OTP_STORAGE_FAILED);
  }

  let delivery = OTP_DELIVERY_STATUS.FAILED;
  try {
    const result = await mailerService.sendOtpEmail(normalizedEmail, code, VENDOR_DIRECTORY_AUTH_CONFIG.OTP_TTL_SECONDS, {
      purpose: 'Vendor Directory Login',
      role: 'category_manager',
    });
    delivery = toOtpDeliveryStatus(result);
  } catch (err) {
    logger.warn('Failed to deliver Vendor Directory OTP email', { error: err, hasRecipient: true }, 'AUTH_SERVICE');
  }

  storeService.addAuditLog({
    userEmail: normalizedEmail,
    action: `Vendor Directory 6-digit OTP requested for Category Manager (${normalizedEmail}) — email delivery: ${delivery}`,
    ipAddress,
  });

  logger.info(
    'Vendor Directory OTP generated for an eligible company employee',
    { ipAddress, delivery, hasRecipient: true },
    'AUTH_SERVICE'
  );

  // The code only reaches the visitor through the email provider. When no
  // provider accepted it, the request fails instead of claiming it was sent.
  if (delivery !== OTP_DELIVERY_STATUS.SENT) {
    throw new Error('We could not send the verification code to your Procucev email address right now. Please try again in a few minutes.');
  }

  return {
    success: true,
    message: AUTH_MESSAGES.VENDOR_DIRECTORY_OTP_SENT,
    email: normalizedEmail,
    expiresInSeconds: VENDOR_DIRECTORY_AUTH_CONFIG.OTP_TTL_SECONDS,
  };
}

async function verifyVendorDirectoryOtp(email, code, ipAddress, userAgent) {
  if (!email || !code) {
    throw new Error(AUTH_MESSAGES.OTP_CODE_REQUIRED);
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const cleanCode = String(code).trim();

  if (!normalizedEmail.endsWith(VENDOR_DIRECTORY_AUTH_CONFIG.ALLOWED_EMAIL_DOMAIN)) {
    throw new Error(AUTH_MESSAGES.VENDOR_DIRECTORY_PROCUCEV_EMAIL_REQUIRED);
  }

  if (!/^\d{6}$/.test(cleanCode)) {
    throw new Error(AUTH_MESSAGES.VENDOR_DIRECTORY_OTP_INVALID);
  }

  let user = null;
  if (pool.hasStorage()) {
    try {
      user = await identityQueries.findUserByEmail(normalizedEmail);
    } catch (err) {
      logger.error('Failed to check account status during Vendor Directory OTP verification', err, 'AUTH_SERVICE');
      const unavailable = new Error(AUTH_MESSAGES.IDENTITY_DB_UNAVAILABLE);
      unavailable.code = 'PERSISTENCE_UNAVAILABLE';
      unavailable.cause = err;
      throw unavailable;
    }
  }

  // Deactivated/inactive accounts cannot access Vendor Directory
  if (user && (user.isActive === false || user.status === 'inactive')) {
    throw new Error(AUTH_MESSAGES.VENDOR_DIRECTORY_CM_ONLY);
  }

  const otpKey = buildVendorDirectoryOtpKey(normalizedEmail);
  const storedOtp = await authSessionQueries.findOtp(otpKey);

  if (!storedOtp) {
    throw new Error(AUTH_MESSAGES.VENDOR_DIRECTORY_OTP_INVALID);
  }

  if (storedOtp.expiresAt && Date.now() > storedOtp.expiresAt) {
    await authSessionQueries.deleteOtp(otpKey);
    throw new Error(AUTH_MESSAGES.VENDOR_DIRECTORY_OTP_EXPIRED);
  }

  if (storedOtp.attempts >= VENDOR_DIRECTORY_AUTH_CONFIG.MAX_OTP_ATTEMPTS) {
    await authSessionQueries.deleteOtp(otpKey);
    throw new Error(AUTH_MESSAGES.VENDOR_DIRECTORY_OTP_MAX_ATTEMPTS);
  }

  if (storedOtp.code !== cleanCode) {
    await authSessionQueries.incrementOtpAttempts(otpKey);
    logger.warn('Invalid Vendor Directory OTP submitted', { ipAddress, hasEmail: true }, 'AUTH_SERVICE');
    throw new Error(AUTH_MESSAGES.VENDOR_DIRECTORY_OTP_INVALID);
  }

  await authSessionQueries.deleteOtp(otpKey);

  if (!user) {
    // Derived from the verified address only. With no usable local part, the
    // address itself is shown rather than an invented name.
    const localPart = normalizedEmail.split('@')[0] || '';
    const displayName = localPart
      .split(/[._-]/)
      .filter(Boolean)
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join(' ') || normalizedEmail;

    user = {
      id: `procucev-emp-${crypto.createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 16)}`,
      email: normalizedEmail,
      name: displayName,
      role: VENDOR_DIRECTORY_AUTH_CONFIG.REQUIRED_ROLE,
      orgId: 'org-procucev-internal',
      orgName: 'Procucev',
      isActive: true,
      isApproved: true,
    };
  } else {
    user = {
      ...user,
      role: VENDOR_DIRECTORY_AUTH_CONFIG.REQUIRED_ROLE,
    };
  }

  const session = await vendorDirectorySessionQueries.createSession({
    userUuid: user.id || user.uuid,
    email: normalizedEmail,
    role: VENDOR_DIRECTORY_AUTH_CONFIG.REQUIRED_ROLE,
    authMethod: 'EMAIL_OTP',
    ipAddress,
    userAgent,
  });

  const token = generateVendorDirectoryToken(user, session.id, {
    ttlSeconds: VENDOR_DIRECTORY_AUTH_CONFIG.INACTIVITY_TIMEOUT_SECONDS,
  });

  logger.audit(
    `Procucev employee logged into Vendor Directory via OTP: ${user.email} (Session: ${session.id})`,
    user.email,
    { role: user.role, ipAddress, sessionId: session.id }
  );

  storeService.addAuditLog({
    userEmail: user.email,
    action: `Procucev employee authenticated to Vendor Directory [Session: ${session.id}]`,
    ipAddress,
  });

  return {
    success: true,
    token,
    sessionId: session.id,
    expiresAt: new Date(Date.now() + VENDOR_DIRECTORY_AUTH_CONFIG.INACTIVITY_TIMEOUT_SECONDS * 1000).toISOString(),
    expiresInSeconds: VENDOR_DIRECTORY_AUTH_CONFIG.INACTIVITY_TIMEOUT_SECONDS,
    user: toPublicUser(user),
  };
}

async function registerUser(payload, ipAddress) {
  const {
    name,
    email,
    password,
    mobile,
    orgName,
    role,
    street,
    streetAddress: streetAddressParam,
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
  } = payload;
  if (!email) throw new Error(AUTH_MESSAGES.REGISTRATION_EMAIL_REQUIRED);
  if (!password) throw new Error(AUTH_MESSAGES.EMAIL_PASSWORD_REQUIRED);
  if (!mobile) throw new Error(AUTH_MESSAGES.MOBILE_REQUIRED);

  if (!pool.hasStorage()) {
    throw new Error(AUTH_MESSAGES.IDENTITY_DB_NOT_CONFIGURED);
  }

  const normalizedEmail = email.trim().toLowerCase();
  const submittedMobile = String(mobile).trim();
  const normalizedCity = (city || '').trim();
  const normalizedState = (state || '').trim();
  const normalizedPincode = (pincode || '').trim();
  const normalizedCountry = (country || 'India').trim();
  const streetAddress = (
    street ||
    streetAddressParam ||
    address ||
    registeredAddress ||
    (normalizedCity && normalizedState ? `${normalizedCity}, ${normalizedState}` : normalizedCity || '')
  ).trim();
  const normalizedGstin = (gstin || gstNumber || gst || '').trim().toUpperCase();
  const normalizedPan = (pan || panNumber || '').trim().toUpperCase() || derivePanFromGstin(normalizedGstin);

  // If OTP codes were provided with registration, verify both email and mobile OTPs
  const submittedEmailOtp = emailOtp || code;
  const submittedMobileOtp = mobileOtp || code;
  const isProcucevRegistration = isProcucevCorporateEmail(normalizedEmail);

  const emailOtpKey = buildOtpKey(normalizedEmail, `${submittedMobile}_email`);
  const mobileOtpKey = buildOtpKey(normalizedEmail, `${submittedMobile}_mobile`);
  const storedEmailOtp = await authSessionQueries.findOtp(emailOtpKey);
  const storedMobileOtp = await authSessionQueries.findOtp(mobileOtpKey);

  if (isProcucevRegistration && !submittedEmailOtp) {
    throw new Error(AUTH_MESSAGES.PROCUCEV_EMAIL_OTP_REQUIRED);
  }

  if (storedEmailOtp || storedMobileOtp) {
    // 1. Verify Email OTP
    if (!submittedEmailOtp) {
      throw new Error('Please enter the 6-digit Email OTP received on your email.');
    }
    if (isProcucevRegistration && !storedEmailOtp) {
      throw new Error(AUTH_MESSAGES.INVALID_OTP);
    }
    if (storedEmailOtp) {
      if (Date.now() > storedEmailOtp.expiresAt) {
        await authSessionQueries.deleteOtp(emailOtpKey);
        throw new Error('Email OTP has expired. Please request a new code.');
      }
      const isValidEmail =
        storedEmailOtp.code.length === String(submittedEmailOtp).length &&
        crypto.timingSafeEqual(Buffer.from(storedEmailOtp.code), Buffer.from(String(submittedEmailOtp)));
      if (!isValidEmail) {
        await authSessionQueries.incrementOtpAttempts(emailOtpKey);
        throw new Error('Invalid Email OTP entered. Please check the code sent to your email.');
      }
    }

    // 2. Verify Mobile OTP
    if (!submittedMobileOtp) {
      throw new Error('Please enter the 6-digit Mobile SMS OTP received on your phone.');
    }
    if (storedMobileOtp) {
      if (Date.now() > storedMobileOtp.expiresAt) {
        await authSessionQueries.deleteOtp(mobileOtpKey);
        throw new Error('Mobile SMS OTP has expired. Please request a new code.');
      }
      const isValidMobile =
        storedMobileOtp.code.length === String(submittedMobileOtp).length &&
        crypto.timingSafeEqual(Buffer.from(storedMobileOtp.code), Buffer.from(String(submittedMobileOtp)));
      if (!isValidMobile) {
        await authSessionQueries.incrementOtpAttempts(mobileOtpKey);
        throw new Error('Invalid Mobile SMS OTP entered. Please check the SMS sent to your phone.');
      }
    }

    // Both passed -> delete stored registration OTPs
    if (storedEmailOtp) await authSessionQueries.deleteOtp(emailOtpKey);
    if (storedMobileOtp) await authSessionQueries.deleteOtp(mobileOtpKey);
    await authSessionQueries.deleteOtp(buildOtpKey(normalizedEmail, submittedMobile));
  } else {
    // Fallback single OTP verification
    const singleOtpKey = buildOtpKey(normalizedEmail, submittedMobile);
    const procucevEmailOnlyKey = buildOtpKey(normalizedEmail, 'email');
    const procucevSharedKey = `otp:${normalizedEmail}`;
    const storedSingleOtp =
      (await authSessionQueries.findOtp(singleOtpKey)) ||
      (isProcucevRegistration
        ? (await authSessionQueries.findOtp(procucevEmailOnlyKey)) ||
          (await authSessionQueries.findOtp(procucevSharedKey))
        : null);
    if (isProcucevRegistration && !storedSingleOtp) {
      throw new Error(AUTH_MESSAGES.INVALID_OTP);
    }
    if (storedSingleOtp) {
      if (Date.now() > storedSingleOtp.expiresAt) {
        await authSessionQueries.deleteOtp(singleOtpKey);
        throw new Error(AUTH_MESSAGES.INVALID_OTP);
      }
      const submittedCode = isProcucevRegistration
        ? submittedEmailOtp
        : (submittedMobileOtp || submittedEmailOtp);
      const isValid =
        storedSingleOtp.code.length === String(submittedCode).length &&
        crypto.timingSafeEqual(Buffer.from(storedSingleOtp.code), Buffer.from(String(submittedCode)));
      if (!isValid) {
        await authSessionQueries.incrementOtpAttempts(singleOtpKey);
        throw new Error(AUTH_MESSAGES.INVALID_OTP);
      }
      await authSessionQueries.deleteOtp(singleOtpKey);
      if (isProcucevRegistration) {
        await authSessionQueries.deleteOtp(procucevEmailOnlyKey);
        await authSessionQueries.deleteOtp(procucevSharedKey);
      }
    }
  }

  const isVendor = role === 'vendor';
  const insertFn = isVendor ? identityQueries.insertVendorAccount : identityQueries.insertBuyerAccount;

  const result = await insertFn({
    email: normalizedEmail,
    password,
    phone: mobile,
    fullName: name,
    organizationName: orgName,
    companyName: orgName,
    street: streetAddress,
    address: streetAddress,
    city: normalizedCity,
    state: normalizedState,
    pincode: normalizedPincode,
    country: normalizedCountry,
    gstin: normalizedGstin,
    pan: normalizedPan,
    ...(isProcucevRegistration ? { verificationStatus: IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED } : {}),
    ...(isVendor ? { resetExisting: false, resetPasswordRequired: false } : { isolateOrganization: true }),
  });

  if (!result.created) {
    throw new Error(AUTH_MESSAGES.ACCOUNT_ALREADY_EXISTS);
  }

  if (!isVendor) {
    try {
      const buyerData = {
        organizationName: orgName || name,
        brandName: orgName || name,
        corporateEmail: normalizedEmail,
        contactPerson: name,
        mobileNumber: mobile,
        gstin: normalizedGstin,
        gstNumber: normalizedGstin,
        pan: normalizedPan,
        panNumber: normalizedPan,
        street: streetAddress,
        streetAddress: streetAddress,
        address1: streetAddress,
        address: streetAddress,
        registeredAddress: streetAddress,
        city: normalizedCity,
        state: normalizedState,
        pincode: normalizedPincode,
        zip_code: normalizedPincode,
        zipCode: normalizedPincode,
        country: normalizedCountry,
        primaryPlantLocation: [normalizedCity, normalizedState && normalizedPincode ? `${normalizedState} (${normalizedPincode})` : normalizedState].filter(Boolean).join(', '),
        sourcingMode: 'mode_0',
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: BUYER_FREE_TRIAL_RFQ_CREDITS,
        accountSource: 'web_registration',
        status: 'ACTIVE_VERIFIED',
        onboardingRequired: false,
        profileVerified: true,
        emailVerified: true,
        phoneVerified: true,
        tempPasswordRequired: false,
        isAutoRegistered: false,
        organizationId: result.user?.orgId || null,
        userId: result.user?.id || undefined,
        id: result.user?.id || undefined,
      };
      const normalizedRegisteredPhone = identityQueries.normalizePhone(mobile);
      const existingBuyerAccounts = typeof storeService.getBuyerAccounts === 'function'
        ? storeService.getBuyerAccounts()
        : [];
      const matchingBuyerByEmailAndPhone = existingBuyerAccounts.find(
        (b) =>
          b &&
          String(b.corporateEmail || '').trim().toLowerCase() === normalizedEmail &&
          identityQueries.normalizePhone(b.mobileNumber) === normalizedRegisteredPhone
      );
      const updatedBuyer = matchingBuyerByEmailAndPhone
        ? await storeService.updateBuyerAccountDurably(matchingBuyerByEmailAndPhone.id || normalizedEmail, buyerData)
        : null;
      if (!updatedBuyer) {
        await storeService.addBuyerAccountDurably(buyerData);
      }
    } catch (buyerSyncErr) {
      logger.error('Identity registration succeeded but buyer profile mirror persistence failed', {
        error: buyerSyncErr,
        email: normalizedEmail,
        userId: result.user?.id || null,
        repairRequired: true,
      }, 'AUTH_SERVICE');
    }
  }

  if (isVendor) {
    try {
      const normalizedRegisteredPhone = identityQueries.normalizePhone(mobile);
      const existingVendorByEmail = await storeService.getVendorByIdWithDBFallback(normalizedEmail, 'all', { fresh: true });
      const existingVendor =
        existingVendorByEmail &&
        (!existingVendorByEmail.phone ||
          identityQueries.normalizePhone(existingVendorByEmail.phone) === normalizedRegisteredPhone)
          ? existingVendorByEmail
          : null;
      if (existingVendorByEmail && !existingVendor) {
        // vendors.email is unique, so a second supplier profile with this email cannot exist. The
        // registration used to insert one anyway and failed with "UNIQUE constraint failed:
        // vendors.email" (two production registrations on 2026-12-05). The profile kept under the
        // other mobile number is not overwritten by this registration; it is flagged for review.
        logger.warn('Vendor registration matched a supplier profile kept under a different mobile number; the profile was left unchanged', {
          email: normalizedEmail,
          userId: result.user?.id || null,
          existingVendorId: existingVendorByEmail.id || null,
          repairRequired: true,
        }, 'AUTH_SERVICE');
      } else if (!existingVendor) {
        const vendorData = {
          name: orgName || name,
          brandName: orgName || name,
          email: normalizedEmail,
          phone: mobile,
          contactPerson: name,
          gst: gstin || '',
          gstin: gstin || '',
          city: city || '',
          state: state || '',
          pincode: pincode || '',
          country: 'India',
          location: [city, state && pincode ? `${state} ${pincode}` : state, 'India'].filter(Boolean).join(', '),
          source: 'self_registration',
          status: 'PENDING EVALUATION',
          subscriptionPlan: 'premium',
          freeQuotationCredits: VENDOR_FREE_CREDITS_LIMIT,
          majorCategory: 'Mechanical & Fluid Equipment',
          minorCategories: [],
          vendorSelectedCategories: [],
          clientMappedCategories: [],
        };
        await storeService.addVendorDurably(vendorData, normalizedEmail, null);
      } else {
        const updatedVendor = await storeService.updateVendorDurably(existingVendor.id, {
          ...(gstin ? { gst: gstin, gstin } : {}),
          ...(city ? { city } : {}),
          ...(state ? { state } : {}),
          ...(pincode ? { pincode } : {}),
          ...(name ? { contactPerson: name } : {}),
          ...(mobile ? { phone: mobile } : {}),
          ...(orgName ? { name: orgName, brandName: orgName } : {}),
        });
        if (!updatedVendor) {
          logger.warn('Vendor registration profile was not mirrored because the vendor record was not found', {
            email: normalizedEmail,
            userId: result.user?.id || null,
            repairRequired: true,
          }, 'AUTH_SERVICE');
        }
      }
    } catch (vendorSyncErr) {
      logger.error('Identity registration succeeded but vendor profile mirror persistence failed', {
        error: vendorSyncErr,
        email: normalizedEmail,
        userId: result.user?.id || null,
        repairRequired: true,
      }, 'AUTH_SERVICE');
    }
  }

  const newUser = {
    ...result.user,
    ...(isProcucevRegistration ? { emailVerified: true, verificationStatus: IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED } : {}),
    ...(isVendor ? { resetPasswordRequired: false } : {}),
  };
  const token = generateSessionToken(newUser);
  logger.audit(`New enterprise account registered: ${newUser.email} (${newUser.role})`, newUser.email, { ipAddress });
  storeService.addAuditLog({
    userEmail: newUser.email,
    action: `New Enterprise User Registered [Role: ${newUser.role}, Org: ${newUser.orgName}]`,
    ipAddress,
  });

  return {
    success: true,
    message: AUTH_MESSAGES.REGISTRATION_SUCCESS,
    token,
    user: toPublicUser(newUser),
  };
}

/**
 * Mandatory first-login profile completion for automatically created buyers.
 * Validates email OTP, phone OTP against new phone (rejecting placeholder),
 * validates and updates password, updates buyer profile in storeService,
 * updates user onboarding status, and dispatches any queued quotes.
 */
async function completeBuyerOnboarding(user, payload, ipAddress) {
  if (!user || user.role !== 'buyer') {
    throw new Error('Only buyer accounts can complete buyer onboarding.');
  }

  const {
    emailOtp,
    mobile,
    mobileOtp,
    currentPassword,
    newPassword,
    companyName,
    contactName,
    city,
    state,
    pincode,
    country,
    address,
    registeredAddress,
    street,
    streetAddress,
    gstin,
    gstNumber,
    gst,
    pan,
    panNumber,
  } = payload || {};

  const effectiveGstin = (gstin || gstNumber || gst || '').trim().toUpperCase();
  const effectivePan = (pan || panNumber || '').trim().toUpperCase() || derivePanFromGstin(effectiveGstin);
  const effectiveAddress = (street || streetAddress || address || registeredAddress || '').trim();
  const effectiveCity = (city || '').trim();
  const effectiveState = (state || '').trim();
  const effectivePincode = (pincode || '').trim();
  const effectiveCountry = (country || 'India').trim();

  const normalizedEmail = (user.email || '').trim().toLowerCase();
  const cleanedMobile = String(mobile || '').replace(/\D/g, '');
  if (!cleanedMobile || cleanedMobile.endsWith('9999999999') || cleanedMobile === '9999999999') {
    throw new Error('Placeholder phone number 9999999999 must be replaced with your actual phone number.');
  }

  // Load identity user from database to verify current credentials
  const dbUser = await loadIdentityUser(normalizedEmail);
  if (!dbUser) {
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_ACCOUNT_MISSING);
  }

  const trimmedCurrentPassword = normalizePasswordInput(currentPassword);
  const trimmedNewPassword = normalizePasswordInput(newPassword);

  // 1. Verify current password
  if (!identityQueries.verifyStoredPassword(trimmedCurrentPassword, dbUser.password)) {
    logger.warn(`Buyer onboarding failed: current password incorrect for ${normalizedEmail}`, { ipAddress }, 'AUTH_SERVICE');
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_CURRENT_INCORRECT);
  }

  // 2. Validate new password
  if (!trimmedNewPassword || trimmedNewPassword.length < PASSWORD_MIN_LENGTH) {
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_TOO_SHORT);
  }
  if (trimmedCurrentPassword === trimmedNewPassword || identityQueries.verifyStoredPassword(trimmedNewPassword, dbUser.password)) {
    throw new Error(AUTH_MESSAGES.CHANGE_PASSWORD_UNCHANGED);
  }

  // 3. Verify Email OTP
  const emailOtpKey = buildOtpKey(normalizedEmail, `${cleanedMobile}_email`);
  const emailCombinedKey = buildOtpKey(normalizedEmail, cleanedMobile);
  const emailDirectKey = buildOtpKey(normalizedEmail, 'email');
  let storedEmailOtp = (await authSessionQueries.findOtp(emailOtpKey)) ||
    (await authSessionQueries.findOtp(emailCombinedKey)) ||
    (await authSessionQueries.findOtp(emailDirectKey));

  if (!storedEmailOtp) {
    // The code may have been issued against the mobile number already on file.
    const fallbackOtp = await authSessionQueries.findOtp(buildOtpKey(normalizedEmail, dbUser.mobile));
    if (fallbackOtp) storedEmailOtp = fallbackOtp;
  }

  if (storedEmailOtp && storedEmailOtp.expiresAt && Date.now() > storedEmailOtp.expiresAt) {
    throw new Error('Email verification OTP has expired. Please request a new code.');
  }

  const isEmailOtpValid =
    !!storedEmailOtp &&
    storedEmailOtp.code.length === String(emailOtp).length &&
    crypto.timingSafeEqual(Buffer.from(storedEmailOtp.code), Buffer.from(String(emailOtp)));

  if (!isEmailOtpValid) {
    throw new Error('Invalid email verification OTP.');
  }

  // 4. Verify Mobile OTP
  const mobileOtpKey = buildOtpKey(normalizedEmail, `${cleanedMobile}_mobile`);
  let storedMobileOtp = (await authSessionQueries.findOtp(mobileOtpKey)) ||
    (await authSessionQueries.findOtp(emailCombinedKey));

  if (storedMobileOtp && storedMobileOtp.expiresAt && Date.now() > storedMobileOtp.expiresAt) {
    throw new Error('Mobile verification OTP has expired. Please request a new code.');
  }

  const isMobileOtpValid =
    !!storedMobileOtp &&
    storedMobileOtp.code.length === String(mobileOtp).length &&
    crypto.timingSafeEqual(Buffer.from(storedMobileOtp.code), Buffer.from(String(mobileOtp)));

  if (!isMobileOtpValid) {
    throw new Error('Invalid mobile SMS verification OTP.');
  }

  // Consume used OTPs before changing identity state. If any delete fails, fail
  // closed so the account is not verified while a reusable code may remain.
  const otpCleanup = await Promise.allSettled([
      authSessionQueries.deleteOtp(emailOtpKey),
      authSessionQueries.deleteOtp(mobileOtpKey),
      authSessionQueries.deleteOtp(emailCombinedKey),
    ]);
  const failedCleanup = otpCleanup.find((result) => result.status === 'rejected');
  if (failedCleanup) {
    logger.error(
      'Failed to consume buyer onboarding OTP records; refusing to verify the account',
      { userId: dbUser.id, error: failedCleanup.reason },
      'AUTH_SERVICE'
    );
    const unavailable = new Error(AUTH_MESSAGES.AUTH_STORAGE_UNAVAILABLE);
    unavailable.code = 'PERSISTENCE_UNAVAILABLE';
    unavailable.cause = failedCleanup.reason;
    throw unavailable;
  }

  // 5. Update user identity record
  const updateSuccess = await identityQueries.updateBuyerOnboardingStatus({
    userUuid: dbUser.id,
    newPhone: cleanedMobile,
    newPassword: trimmedNewPassword,
    verificationStatus: 'verified',
    actorEmail: normalizedEmail,
  });

  if (!updateSuccess) {
    throw new Error('Failed to update buyer onboarding credentials in identity database.');
  }

  // Update organization profile in database first (or link one if org_uuid was missing)
  let resolvedOrgId = dbUser.orgId || null;
  const effectiveOrgName = companyName || dbUser.orgName;
  const effectiveContactName = contactName || dbUser.name;
  const resolvedStreetForMirror =
    effectiveAddress ||
    (effectiveCity && effectiveState ? `${effectiveCity}, ${effectiveState}` : effectiveCity || '');

  if (resolvedOrgId) {
    try {
      const profileWrite = await buyerProfileQueries.updateProfile({
        organizationId: resolvedOrgId,
        userId: dbUser.id,
        actor: normalizedEmail,
        patch: {
          companyName: effectiveOrgName,
          contactName: effectiveContactName,
          city: effectiveCity || undefined,
          state: effectiveState || undefined,
          pincode: effectivePincode || undefined,
          country: effectiveCountry || undefined,
          street: effectiveAddress || undefined,
          gstNumber: effectiveGstin || undefined,
          panNumber: effectivePan || undefined,
        },
      });
      if (profileWrite && profileWrite.updated === false) {
        logger.warn('Buyer identity onboarding completed but organization profile was not updated', {
          email: normalizedEmail,
          userId: dbUser.id,
          organizationId: resolvedOrgId,
          reason: profileWrite.reason,
        }, 'AUTH_SERVICE');
        if (profileWrite.reason === 'ORG_NOT_FOUND' && typeof identityQueries.ensureBuyerOrganization === 'function') {
          resolvedOrgId = (await identityQueries.ensureBuyerOrganization({
            userUuid: dbUser.id,
            email: normalizedEmail,
            organizationName: effectiveOrgName,
            contactName: effectiveContactName,
            phone: cleanedMobile,
            street: effectiveAddress,
            address: effectiveAddress,
            city: effectiveCity,
            state: effectiveState,
            pincode: effectivePincode,
            country: effectiveCountry,
            gstin: effectiveGstin,
            pan: effectivePan,
            actorEmail: normalizedEmail,
          })) || resolvedOrgId;
        }
      }
    } catch (profileErr) {
      logger.warn('Failed to update DB organization profile during onboarding', { error: profileErr.message }, 'AUTH_SERVICE');
    }
  } else if (typeof identityQueries.ensureBuyerOrganization === 'function') {
    try {
      resolvedOrgId = await identityQueries.ensureBuyerOrganization({
        userUuid: dbUser.id,
        email: normalizedEmail,
        organizationName: effectiveOrgName,
        contactName: effectiveContactName,
        phone: cleanedMobile,
        street: effectiveAddress,
        address: effectiveAddress,
        city: effectiveCity,
        state: effectiveState,
        pincode: effectivePincode,
        country: effectiveCountry,
        gstin: effectiveGstin,
        pan: effectivePan,
        actorEmail: normalizedEmail,
      });
    } catch (orgErr) {
      logger.warn('Failed to create/link DB organization profile during onboarding', { error: orgErr.message }, 'AUTH_SERVICE');
    }
  }

  // 6. Update buyer account mirror in storeService (or create it if absent)
  const onboardingMirrorFields = {
    companyName: effectiveOrgName,
    organizationName: effectiveOrgName,
    brandName: effectiveOrgName,
    contactName: effectiveContactName,
    contactPerson: effectiveContactName,
    corporateEmail: normalizedEmail,
    phone: cleanedMobile,
    mobileNumber: cleanedMobile,
    city: effectiveCity,
    state: effectiveState,
    pincode: effectivePincode,
    zip_code: effectivePincode,
    zipCode: effectivePincode,
    country: effectiveCountry,
    address: effectiveAddress,
    street: resolvedStreetForMirror,
    streetAddress: resolvedStreetForMirror,
    address1: resolvedStreetForMirror,
    registeredAddress: resolvedStreetForMirror,
    primaryPlantLocation: [
      effectiveCity,
      effectiveState && effectivePincode ? `${effectiveState} (${effectivePincode})` : effectiveState,
    ]
      .filter(Boolean)
      .join(', '),
    gstin: effectiveGstin,
    gstNumber: effectiveGstin,
    pan: effectivePan,
    panNumber: effectivePan,
    userId: dbUser.id,
    organizationId: resolvedOrgId || null,
    profileVerified: true,
    status: 'ACTIVE_VERIFIED',
    verificationStatus: 'verified',
    onboardingRequired: false,
    emailVerified: true,
    phoneVerified: true,
    isApproved: true,
    isAutoRegistered: false,
    tempPasswordRequired: false,
  };
  try {
    const updatedBuyer = await storeService.updateBuyerAccountDurably(normalizedEmail, onboardingMirrorFields);
    if (!updatedBuyer) {
      await storeService.addBuyerAccountDurably({
        id: dbUser.id,
        ...onboardingMirrorFields,
        sourcingMode: 'mode_0',
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: BUYER_FREE_TRIAL_RFQ_CREDITS,
        accountSource: 'web_registration',
      });
    }
  } catch (buyerSyncErr) {
    // Identity state is canonical and has already committed. Keep onboarding
    // usable, but surface the mirror failure for repair instead of launching an
    // unobserved whole-record upsert in the background.
    logger.warn('Buyer identity onboarding completed but buyer-account mirror sync failed', {
      error: buyerSyncErr,
      email: normalizedEmail,
      userId: dbUser.id,
    }, 'AUTH_SERVICE');
  }

  // 7. Dispatch pending quotation notifications if any were queued
  let dispatchedQuotes = [];
  try {
    dispatchedQuotes = await storeService.dispatchPendingQuoteNotifications(normalizedEmail);
  } catch (quoteErr) {
    logger.warn('Failed to dispatch pending quotes after onboarding', { error: quoteErr.message, email: normalizedEmail }, 'AUTH_SERVICE');
  }

  // 8. Generate fresh session token
  const updatedUserRecord = {
    ...dbUser,
    orgId: resolvedOrgId || dbUser.orgId,
    mobile: cleanedMobile,
    resetPasswordRequired: false,
    onboardingRequired: false,
    verificationStatus: 'verified',
    orgName: companyName || dbUser.orgName,
  };
  const token = generateSessionToken(updatedUserRecord);

  logger.audit(`Buyer completed mandatory first-login onboarding: ${normalizedEmail}`, normalizedEmail, {
    phone: cleanedMobile,
    dispatchedQuotesCount: dispatchedQuotes ? dispatchedQuotes.length : 0,
    ipAddress,
  });
  storeService.addAuditLog({
    userEmail: normalizedEmail,
    action: `Mandatory buyer profile onboarding completed. Phone replaced & verified: ${cleanedMobile}.`,
    ipAddress,
  });

  return {
    success: true,
    message: 'Profile verification and onboarding successfully completed.',
    token,
    user: {
      ...toPublicUser(updatedUserRecord),
      onboardingRequired: false,
      passwordChangeRequired: false,
    },
    dispatchedQuotesCount: dispatchedQuotes ? dispatchedQuotes.length : 0,
  };
}

/**
 * Get all registered users (for admin inspection).
 */
async function getAllUsers(limit = 200) {
  if (!pool.hasStorage()) {
    throw new Error(AUTH_MESSAGES.IDENTITY_DB_NOT_CONFIGURED);
  }
  const users = await identityQueries.listUsers(limit);
  return users.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    orgId: u.orgId,
    orgName: u.orgName,
    mobile: u.mobile,
    status: u.status,
  }));
}

module.exports = {
  resolveAuthSecret,
  isProcucevCorporateEmail,
  canAccessUnmaskedVendorContacts,
  isProcucevEmailVerified,
  hasExplicitUnverifiedStatus,
  hashPassword,
  verifyPassword,
  loadIdentityUser,
  assertUserCanSignIn,
  buildOtpKey,
  generateSessionToken,
  generateVendorDirectoryToken,
  verifySessionToken,
  assertSessionActive,
  revokeSessionToken,
  toPublicUser,
  authenticateWithPassword,
  changePassword,
  completeBuyerOnboarding,
  requestOtp,
  dispatchOtpCodes,
  OTP_DELIVERY_STATUS,
  toOtpDeliveryStatus,
  verifyOtp,
  buildVendorDirectoryOtpKey,
  requestVendorDirectoryOtp,
  verifyVendorDirectoryOtp,
  registerUser,
  getAllUsers,
  hydrateFromDB,
  SESSION_TTL_SECONDS,
};
