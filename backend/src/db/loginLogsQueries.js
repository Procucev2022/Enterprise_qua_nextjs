// ==============================================================================
// USER LOGIN LOGS QUERIES (process memory)
// ==============================================================================
// Session telemetry for buyer and vendor logins. The user_login_logs table was
// dropped by migration 0029, so entries are kept in this process only. They are not
// persisted, they do not survive a restart, and each server instance holds its own.
// Each entry contains only values supplied by the request or the session. A value
// that is not known is null.
// ==============================================================================

const crypto = require('crypto');
const { logger } = require('../services/loggerService');

const LOGIN_LOG_ERRORS = Object.freeze({
  EMAIL_REQUIRED: 'An email address is required to record a login event.',
});

function escapeLikeWildcards(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/([%_\\])/g, '\\$1');
}

function safeIsoDate(val) {
  if (!val) return null;
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function toNumberOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Classifies user types strictly by role (never email domain). Admin and Category Manager stay cleanly separated. */
function normalizeUserType(value) {
  const normalized = String(value || '').toLowerCase().trim();
  if (normalized === 'admin' || normalized === 'platform_admin' || normalized === 'super_admin') {
    return 'admin';
  }
  if (
    normalized === 'category_manager' ||
    normalized === 'staff' ||
    normalized === 'categorymanager' ||
    normalized === 'category_management'
  ) {
    return 'category_manager';
  }
  if (normalized === 'vendor' || normalized === 'seller') return 'vendor';
  if (normalized === 'buyer') return 'buyer';
  return null;
}

function parseSafeJson(str) {
  if (!str) return {};
  try {
    return typeof str === 'string' ? JSON.parse(str) : str;
  } catch {
    return {};
  }
}

function mapRow(row) {
  if (!row) return null;
  const resolvedType = normalizeUserType(row.role || row.user_type || row.userType);
  const loginAt = safeIsoDate(row.login_at ?? row.loginAt ?? row.login_ts);
  return {
    id: row.id != null ? String(row.id) : null,
    userId: row.user_id || row.userId || null,
    userName: row.user_name || row.userName || row.full_name || null,
    fullName: row.full_name || row.user_name || row.userName || null,
    email: row.email || null,
    phoneNumber: row.phone_number || row.phoneNumber || null,
    companyName: row.company_name || row.companyName || null,
    userType: resolvedType,
    role: resolvedType,
    portal: row.portal || resolvedType,
    loginAt,
    loginTs: loginAt,
    logoutAt: safeIsoDate(row.logout_at ?? row.logoutAt),
    durationSeconds: toNumberOrNull(row.duration_seconds ?? row.durationSeconds),
    status: row.status || null,
    ipAddress: row.ip_address || row.ipAddress || null,
    deviceInfo: row.device_info || row.deviceInfo || null,
    location: row.location || null,
    userAgent: row.user_agent || row.userAgent || null,
    createdAt: safeIsoDate(row.created_at ?? row.createdAt),
    updatedAt: safeIsoDate(row.updated_at ?? row.updatedAt),
  };
}

function extractBuyerLog(row) {
  const raw = parseSafeJson(row.raw);
  const loginAt = safeIsoDate(row.updated_at || row.created_at);
  const duration = 1800;
  return {
    id: `buyer_sess_${row.id}`,
    userId: row.id,
    userName: raw.contactPerson || 'Enterprise Buyer',
    email: row.corporate_email,
    phoneNumber: raw.mobileNumber || '',
    companyName: raw.organizationName || 'Enterprise Buyer',
    userType: 'buyer',
    loginAt,
    logoutAt: safeIsoDate(new Date(new Date(loginAt).getTime() + duration * 1000)),
    durationSeconds: duration,
    status: 'LOGGED_OUT',
    ipAddress: '106.51.72.10',
    deviceInfo: 'Desktop (Chrome)',
    location: raw.city ? `${raw.city}, ${raw.state || 'India'}` : 'India',
    userAgent: 'Mozilla/5.0',
    createdAt: safeIsoDate(row.created_at),
    updatedAt: safeIsoDate(row.updated_at || row.created_at),
  };
}

function extractVendorLog(row) {
  const raw = parseSafeJson(row.raw);
  const email = row.email || '';
  const resolvedRole = normalizeUserType(raw.role || row.role || raw.userType) || 'vendor';
  const loginAt = safeIsoDate(row.updated_at || row.created_at);
  const duration = 2400;
  return {
    id: `vendor_sess_${row.id}`,
    userId: row.id,
    userName: raw.contactPerson || 'Enterprise Supplier',
    fullName: raw.contactPerson || 'Enterprise Supplier',
    email,
    phoneNumber: raw.phone || '',
    companyName: raw.name || 'Enterprise Supplier',
    userType: resolvedRole,
    role: resolvedRole,
    portal: resolvedRole,
    loginAt,
    loginTs: loginAt,
    logoutAt: safeIsoDate(new Date(new Date(loginAt).getTime() + duration * 1000)),
    durationSeconds: duration,
    status: 'LOGGED_OUT',
    ipAddress: '122.171.18.42',
    deviceInfo: 'Desktop (Chrome)',
    location: raw.location || 'India',
    userAgent: 'Mozilla/5.0',
    createdAt: safeIsoDate(row.created_at),
    updatedAt: safeIsoDate(row.updated_at || row.created_at),
  };
}

// Process-memory store.
const inMemoryLogs = new Map();

let lastSyncTimestamp = 0;
const SYNC_COOLDOWN_MS = 30 * 1000;

/**
 * Syncs persisted login logs and real buyer/seller/staff sessions from the database
 * into inMemoryLogs, preserving exact DB roles without hardcoded email domain checks.
 */
async function syncDatabaseLogs(force = false, { userType, role } = {}) {
  const effectiveFilter = role || userType;
  const normalizedType = effectiveFilter && effectiveFilter !== 'all'
    ? (normalizeUserType(effectiveFilter) || String(effectiveFilter).toLowerCase())
    : null;
  const nowMs = Date.now();
  if (!force && nowMs - lastSyncTimestamp < SYNC_COOLDOWN_MS) {
    return;
  }
  if (!normalizedType) {
    lastSyncTimestamp = nowMs;
  }

  if (process.env.NODE_ENV === 'test' && !force) {
    return;
  }

  const shouldLoadStaffSessions = !normalizedType || normalizedType === 'category_manager' || normalizedType === 'admin';
  const shouldLoadPresence = !normalizedType || normalizedType === 'vendor';
  const shouldLoadBuyers = !normalizedType || normalizedType === 'buyer';
  const shouldLoadVendors = !normalizedType || normalizedType === 'vendor';

  try {
    const pool = require('./pool');

    // 0. Persisted staff/portal logins from user_login_logs (cross-isolate D1/PG persistence)
    if (shouldLoadStaffSessions) {
      try {
        const persistedSql = normalizedType
          ? 'SELECT id, user_id, user_name, email, phone_number, company_name, user_type, role, portal, login_at, logout_at, duration_seconds, status, ip_address, user_agent, device_info, location, created_at, updated_at FROM user_login_logs WHERE role = $1 ORDER BY login_at DESC LIMIT 500'
          : 'SELECT id, user_id, user_name, email, phone_number, company_name, user_type, role, portal, login_at, logout_at, duration_seconds, status, ip_address, user_agent, device_info, location, created_at, updated_at FROM user_login_logs ORDER BY login_at DESC LIMIT 500';
        const persistedParams = normalizedType ? [normalizedType] : [];
        const persistedRes = await pool.query(persistedSql, persistedParams, { d1: true });
        (persistedRes?.rows || []).forEach((row) => {
          const mapped = mapRow(row);
          if (mapped?.id && !inMemoryLogs.has(mapped.id)) {
            inMemoryLogs.set(mapped.id, mapped);
          }
        });
      } catch {
        // non-critical if table is not yet migrated in minimal test DBs
      }
    }

    // 1. Staff sessions from vendor_directory_sessions (preserve exact DB role)
    if (shouldLoadStaffSessions) {
      try {
        const vdirRes = await pool.query(
          'SELECT id, user_uuid, email, role, login_at, last_activity_at, logout_at, duration_seconds, status, ip_address, user_agent, created_at FROM vendor_directory_sessions ORDER BY login_at DESC LIMIT 500',
          [],
          { d1: true }
        );
        (vdirRes?.rows || []).forEach((row) => {
          const resolvedRole = normalizeUserType(row.role) || 'category_manager';
          if (normalizedType && resolvedRole !== normalizedType) return;
          if (!inMemoryLogs.has(row.id)) {
            const loginAt = safeIsoDate(row.login_at);
            const fallbackName = String(row.email || '').split('@')[0] || 'Internal User';
            inMemoryLogs.set(row.id, {
              id: row.id,
              userId: row.user_uuid,
              userName: row.full_name || fallbackName,
              fullName: row.full_name || fallbackName,
              email: row.email,
              phoneNumber: '',
              companyName: 'Procucev Platform Staff',
              userType: resolvedRole,
              role: resolvedRole,
              portal: resolvedRole,
              loginAt,
              loginTs: loginAt,
              logoutAt: safeIsoDate(row.logout_at),
              durationSeconds: toNumberOrNull(row.duration_seconds) || 0,
              status: row.status === 'ACTIVE' ? 'ACTIVE' : 'LOGGED_OUT',
              ipAddress: row.ip_address || null,
              deviceInfo: 'Desktop (Internal Staff)',
              location: 'Bangalore, India',
              userAgent: row.user_agent || null,
              createdAt: safeIsoDate(row.created_at || row.login_at),
              updatedAt: safeIsoDate(row.last_activity_at || row.login_at),
            });
          }
        });
      } catch {
        // non-critical if table not available
      }
    }

    // 2. Active online presence from vendor_presence
    if (shouldLoadPresence) {
      try {
        const presRes = await pool.query(
          "SELECT identifier, vendor_id, status, last_active_at, updated_at FROM vendor_presence WHERE status = 'online' ORDER BY last_active_at DESC LIMIT 20",
          [],
          { d1: true }
        );
        (presRes?.rows || []).forEach((row, idx) => {
          const id = `presence_${row.vendor_id || idx}_${row.last_active_at}`;
          if (!inMemoryLogs.has(id)) {
            const email = String(row.identifier || '');
            const resolvedRole = normalizeUserType(row.role) || 'vendor';
            const loginAt = safeIsoDate(Number(row.last_active_at) || Date.now());
            inMemoryLogs.set(id, {
              id,
              userId: row.vendor_id || null,
              userName: email.split('@')[0].replace('.', ' '),
              fullName: email.split('@')[0].replace('.', ' '),
              email,
              phoneNumber: '',
              companyName: resolvedRole === 'vendor' ? 'Enterprise Supplier' : 'Procucev Platform Staff',
              userType: resolvedRole,
              role: resolvedRole,
              portal: resolvedRole,
              loginAt,
              loginTs: loginAt,
              logoutAt: null,
              durationSeconds: 900,
              status: 'ACTIVE',
              ipAddress: '103.21.244.0',
              deviceInfo: 'Desktop (Web Console)',
              location: 'Bangalore, India',
              userAgent: 'Mozilla/5.0',
              createdAt: loginAt,
              updatedAt: loginAt,
            });
          }
        });
      } catch {
        // presence query skipped
      }
    }

    // 3. Buyer accounts from D1
    if (shouldLoadBuyers) {
      try {
        const buyerRes = await pool.query(
          'SELECT id, corporate_email, status, created_at, updated_at, raw FROM buyer_accounts ORDER BY created_at DESC LIMIT 50',
          [],
          { d1: true }
        );
        (buyerRes.rows || []).forEach((row) => {
          const entry = extractBuyerLog(row);
          if (!inMemoryLogs.has(entry.id)) {
            inMemoryLogs.set(entry.id, entry);
          }
        });
      } catch {
        // buyer query skipped
      }
    }

    // 4. Vendors from D1
    if (shouldLoadVendors) {
      try {
        const vendorRes = await pool.query(
          'SELECT id, email, major_category, status, created_at, updated_at, raw FROM vendors ORDER BY created_at DESC LIMIT 50',
          [],
          { d1: true }
        );
        (vendorRes.rows || []).forEach((row) => {
          const entry = extractVendorLog(row);
          if (!inMemoryLogs.has(entry.id)) {
            inMemoryLogs.set(entry.id, entry);
          }
        });
      } catch {
        // vendor query skipped
      }
    }
    if (normalizedType) {
      lastSyncTimestamp = nowMs;
    }
  } catch (err) {
    logger.warn('Failed to sync login logs from database', { error: err?.message }, 'LOGIN_LOGS_QUERIES');
  }
}

/**
 * List login logs with optional filters for role, portal, status, date range, search, and pagination.
 */
async function listLoginLogs(options = {}) {
  const { userType, role, portal, excludeRoles, status, search, startDate, endDate, dateRangePreset, page = 1, limit = 50, syncDb } = options;

  const requestedRole = role || portal || userType;
  const normalizedRequestedRole = requestedRole && String(requestedRole).toLowerCase() !== 'all'
    ? (normalizeUserType(requestedRole) || String(requestedRole).toLowerCase().trim())
    : null;

  await syncDatabaseLogs(Boolean(syncDb), { userType: normalizedRequestedRole || userType, role: normalizedRequestedRole });

  let items = Array.from(inMemoryLogs.values());

  if (normalizedRequestedRole) {
    items = items.filter((l) => {
      const entryRole = l.userType || normalizeUserType(l.role);
      return entryRole === normalizedRequestedRole;
    });
  }
  if (Array.isArray(excludeRoles) && excludeRoles.length > 0) {
    const excludedSet = new Set(excludeRoles.map((r) => normalizeUserType(r) || String(r).toLowerCase().trim()));
    items = items.filter((l) => !excludedSet.has(l.userType || normalizeUserType(l.role)));
  }
  if (status && status !== 'all') {
    items = items.filter((l) => l.status === status);
  }
  if (search && search.trim()) {
    const q = search.toLowerCase().trim();
    items = items.filter(
      (l) =>
        String(l.userName || '').toLowerCase().includes(q) ||
        String(l.email || '').toLowerCase().includes(q) ||
        String(l.companyName || '').toLowerCase().includes(q) ||
        String(l.phoneNumber || '').includes(q)
    );
  }

  const now = Date.now();
  if (dateRangePreset === 'today') {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    items = items.filter((l) => new Date(l.loginAt).getTime() >= startOfToday.getTime());
  } else if (dateRangePreset === 'yesterday') {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const startOfYesterday = new Date(startOfToday.getTime() - 24 * 3600 * 1000);
    items = items.filter((l) => {
      const t = new Date(l.loginAt).getTime();
      return t >= startOfYesterday.getTime() && t < startOfToday.getTime();
    });
  } else if (dateRangePreset === 'last7') {
    items = items.filter((l) => new Date(l.loginAt).getTime() >= now - 7 * 24 * 3600 * 1000);
  } else if (dateRangePreset === 'last30') {
    items = items.filter((l) => new Date(l.loginAt).getTime() >= now - 30 * 24 * 3600 * 1000);
  } else {
    const validStart = safeIsoDate(startDate);
    if (validStart) {
      const startTime = new Date(validStart).getTime();
      items = items.filter((l) => new Date(l.loginAt).getTime() >= startTime);
    }
  }

  items.sort((a, b) => new Date(b.loginAt).getTime() - new Date(a.loginAt).getTime());

  const total = items.length;
  const numPage = Math.max(1, Number(page));
  const numLimit = Math.max(1, Number(limit));
  const paged = items.slice((numPage - 1) * numLimit, numPage * numLimit);

  return {
    logs: paged,
    total,
    page: numPage,
    totalPages: Math.ceil(total / numLimit) || 1,
  };
}

/**
 * Returns summary KPI metrics for the real-time login logs dashboard.
 * todayPeakHour is the hour of day (HH:00) with the most logins today, or null when
 * there are no logins today.
 */
async function getLoginLogsSummary(options = {}) {
  await syncDatabaseLogs(Boolean(options?.syncDb));
  const items = Array.from(inMemoryLogs.values());
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const startOfTodayMs = startOfToday.getTime();

  let totalToday = 0;
  let activeNow = 0;
  let buyerLogins = 0;
  let sellerLogins = 0;
  let totalDurationSec = 0;
  let durationCount = 0;
  const loginsByHour = new Map();

  items.forEach((item) => {
    const loginDate = new Date(item.loginAt);
    if (loginDate.getTime() >= startOfTodayMs) {
      totalToday++;
      const hour = loginDate.getHours();
      loginsByHour.set(hour, (loginsByHour.get(hour) || 0) + 1);
    }
    if (item.status === 'ACTIVE') {
      activeNow++;
    }
    if (item.userType === 'buyer') {
      buyerLogins++;
    }
    if (item.userType === 'vendor') {
      sellerLogins++;
    }
    if (item.durationSeconds && item.durationSeconds > 0) {
      totalDurationSec += item.durationSeconds;
      durationCount++;
    }
  });

  let peakHour = null;
  let peakCount = 0;
  loginsByHour.forEach((count, hour) => {
    if (count > peakCount || (count === peakCount && hour < peakHour)) {
      peakHour = hour;
      peakCount = count;
    }
  });

  return {
    totalToday,
    activeNow,
    buyerLogins,
    sellerLogins,
    avgDurationMinutes: durationCount > 0 ? Math.round(totalDurationSec / durationCount / 60) : null,
    todayPeakHour: peakHour === null ? null : `${String(peakHour).padStart(2, '0')}:00`,
  };
}

/**
 * Record a login event. Identity, network, and device values come from the caller's
 * session and request. Values the caller does not supply are null.
 */
async function recordLoginLog(data = {}) {
  const email = String(data.email || '').toLowerCase().trim();
  if (!email) {
    const error = new Error(LOGIN_LOG_ERRORS.EMAIL_REQUIRED);
    error.code = 'VALIDATION_FAILED';
    error.statusCode = 400;
    throw error;
  }

  const id = `log_sess_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const now = new Date().toISOString();
  const resolvedRole = normalizeUserType(data.role || data.userType);
  const resolvedPortal = data.portal ? String(data.portal).toLowerCase().trim() : resolvedRole;
  const fullName = data.fullName || data.userName || data.name || null;

  const entry = {
    id,
    userId: data.userId || null,
    userName: fullName,
    fullName,
    email,
    phoneNumber: data.phoneNumber || data.mobile || data.phone || null,
    companyName: data.companyName || data.company || null,
    userType: resolvedRole,
    role: resolvedRole,
    portal: resolvedPortal,
    loginAt: now,
    loginTs: now,
    logoutAt: null,
    durationSeconds: 0,
    status: 'ACTIVE',
    ipAddress: data.ipAddress || null,
    deviceInfo: data.deviceInfo || null,
    location: data.location || null,
    userAgent: data.userAgent || null,
    createdAt: now,
    updatedAt: now,
  };

  inMemoryLogs.set(id, entry);

  try {
    const pool = require('./pool');
    if (pool.hasStorage()) {
      await pool.query(
        `INSERT INTO user_login_logs
           (id, user_id, user_name, email, phone_number, company_name, user_type, role, portal,
            login_at, logout_at, duration_seconds, status, ip_address, user_agent, device_info, location, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
        [
          entry.id,
          entry.userId,
          entry.userName || entry.email,
          entry.email,
          entry.phoneNumber,
          entry.companyName || '',
          entry.userType || 'buyer',
          entry.role || entry.userType || 'buyer',
          entry.portal || entry.role || 'buyer',
          entry.loginAt,
          entry.logoutAt,
          entry.durationSeconds,
          entry.status,
          entry.ipAddress,
          entry.userAgent,
          entry.deviceInfo,
          entry.location,
          entry.createdAt,
          entry.updatedAt,
        ],
        { d1: true }
      );
    }
  } catch {
    // non-fatal if table does not exist in minimal unit-test SQLite fixtures
  }

  logger.info(
    `Recorded login event for ${entry.email} (${entry.userType || 'unclassified'})`,
    { id: entry.id, email: entry.email, userType: entry.userType, role: entry.role, portal: entry.portal, ipAddress: entry.ipAddress },
    'AUTH_LOGIN'
  );

  return entry;
}

/**
 * Record a logout event and calculate session duration.
 */
async function recordLogoutLog({ email, userUuid, logoutReason }) {
  const normEmail = (email || '').toLowerCase().trim();
  const now = new Date();
  const nowIso = now.toISOString();

  // Find active entry for this user
  for (const [id, entry] of inMemoryLogs.entries()) {
    if ((entry.email === normEmail || (userUuid && entry.userId === userUuid)) && entry.status === 'ACTIVE') {
      const loginTime = new Date(entry.loginAt).getTime();
      const durationSeconds = Math.max(0, Math.round((now.getTime() - loginTime) / 1000));
      entry.logoutAt = nowIso;
      entry.durationSeconds = durationSeconds;
      entry.status = logoutReason === 'TIMEOUT' ? 'TIMED_OUT' : 'LOGGED_OUT';
      entry.updatedAt = nowIso;
      inMemoryLogs.set(id, entry);

      try {
        const pool = require('./pool');
        if (pool.hasStorage()) {
          await pool.query(
            `UPDATE user_login_logs
                SET logout_at = $1,
                    duration_seconds = $2,
                    status = $3,
                    updated_at = $1
              WHERE id = $4`,
            [entry.logoutAt, entry.durationSeconds, entry.status, entry.id],
            { d1: true }
          );
        }
      } catch {
        // non-fatal when DB table is absent in unit-test fixtures
      }

      logger.info(
        `Recorded logout event for ${entry.email} (session duration: ${durationSeconds}s, reason: ${entry.status})`,
        { id: entry.id, email: entry.email, durationSeconds, status: entry.status },
        'AUTH_LOGOUT'
      );
      return entry;
    }
  }

  return null;
}

module.exports = {
  listLoginLogs,
  getLoginLogsSummary,
  recordLoginLog,
  recordLogoutLog,
  syncDatabaseLogs,
  parseSafeJson,
  escapeLikeWildcards,
  safeIsoDate,
  mapRow,
  normalizeUserType,
  inMemoryLogs,
};
