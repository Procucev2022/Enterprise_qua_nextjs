// ==============================================================================
// ADMIN ACCOUNTS QUERIES (PostgreSQL + Cloudflare D1 + Memory Fallback)
// ==============================================================================
// Single-source-of-truth queries and atomic mutations for /api/admin/accounts.
// Ensures 1:1 count and row parity across `"user"`, `organization`,
// `buyer_accounts`, `vendors`, and `rfqs`, executing atomically via D1
// `db.batch([...])` (without BEGIN TRANSACTION) or PostgreSQL `withTransaction`.
// ==============================================================================

const crypto = require('crypto');
const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const identityQueries = require('./identityQueries');
const authSessionQueries = require('./authSessionQueries');
const userSearchTextQueries = require('./userSearchTextQueries');
const vendorStatSnapshotQueries = require('./vendorStatSnapshotQueries');
const { queryCache } = require('./queryCache');
const { logger } = require('../services/loggerService');
const {
  IDENTITY_MASTER_DATA,
  ADMIN_ACCOUNT_LIMITS,
  ADMIN_ACCOUNT_MESSAGES,
} = require('../config/constants');

const {
  BUYER_ROLE_NAMES,
  VENDOR_ROLE_NAMES,
  ALL_MANAGED_ROLE_NAMES,
  BUYER_ROLE_SQL_LIST,
  VENDOR_ROLE_SQL_LIST,
  ALL_ROLE_SQL_LIST,
} = identityQueries;

const SORT_FIELD_SQL_MAP = Object.freeze({
  companyName: "lower(coalesce(nullif(trim(u.organization_name), ''), o.organization_name, ''))",
  name: "lower(coalesce(nullif(trim(u.full_name), ''), u.first_name, ''))",
  email: "lower(coalesce(nullif(trim(u.email), ''), u.username, ''))",
  phone: "coalesce(u.phone, o.organization_phonenumber, '')",
  password: "coalesce(u.password, '')",
  address: "lower(coalesce(o.address1, o.city, o.state, ''))",
  registerDate: 'u.created_ts',
  role: 'lower(r.role_name)',
  status: 'u.is_active',
});

const USER_ACCOUNT_SELECT = `
  SELECT u.uuid AS id,
         u.username,
         u.email,
         u.full_name,
         u.first_name,
         u.phone,
         u.password,
         u.organization_name,
         u.org_uuid,
         u.created_ts,
         u.is_active,
         r.role_name,
         o.organization_name AS org_table_name,
         o.organization_phonenumber AS org_phone,
         o.address1,
         o.city,
         o.state,
         o.pincode,
         o.zip_code,
         o.country
    FROM "user" u
    LEFT JOIN role r ON r.uuid = u.role_uuid
    LEFT JOIN organization o ON o.uuid = u.org_uuid
`;

function getD1Client() {
  return d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
}

function hasD1Runtime() {
  return Boolean(getD1Client());
}

function mapRoleToPortalSlug(roleName) {
  if (!roleName) return null;
  const lowered = String(roleName).trim().toLowerCase();
  if (BUYER_ROLE_NAMES.includes(lowered)) return 'buyer';
  if (VENDOR_ROLE_NAMES.includes(lowered)) return 'vendor';
  return identityQueries.mapRoleName(roleName);
}

function formatAccountAddress(row) {
  if (!row) return '';
  const base = String(row.address1 || row.address || '').trim();
  const parts = base ? [base] : [];
  for (const segment of [row.city, row.state, row.pincode || row.zip_code]) {
    const clean = String(segment || '').trim();
    if (clean && !parts.join(' ').toLowerCase().includes(clean.toLowerCase())) {
      parts.push(clean);
    }
  }
  return parts.join(', ');
}

function parseAddressParts(rawAddress) {
  const clean = String(rawAddress || '').trim();
  if (!clean) {
    return { address1: '', city: '', state: '' };
  }
  const tokens = clean.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 1) {
    return { address1: clean, city: tokens[0], state: '' };
  }
  return {
    address1: clean,
    city: tokens[tokens.length - 2],
    state: tokens[tokens.length - 1],
  };
}

function deriveCompanyName(email, explicitCompanyName) {
  const trimmed = String(explicitCompanyName || '').trim();
  if (trimmed) return trimmed;
  const domainPart = String(email).split('@')[1] || '';
  const domainRoot = domainPart.split('.')[0] || '';
  if (domainRoot && !['gmail', 'yahoo', 'outlook', 'hotmail'].includes(domainRoot.toLowerCase())) {
    return domainRoot.charAt(0).toUpperCase() + domainRoot.slice(1);
  }
  const localPart = String(email).split('@')[0];
  return `${localPart} Enterprises`;
}

function mapAccountRow(row) {
  if (!row) return null;
  const roleSlug = mapRoleToPortalSlug(row.role_name);
  const email = String(row.email || row.username).trim().toLowerCase();
  return {
    id: row.id,
    companyName: String(row.organization_name || row.org_table_name || '').trim(),
    name: String(row.full_name || row.first_name || '').trim(),
    email,
    phone: String(row.phone || row.org_phone || '').trim(),
    password: row.password != null ? String(row.password) : '',
    address: formatAccountAddress(row),
    registerDate: row.created_ts || '',
    role: roleSlug === 'vendor' ? 'vendor' : 'buyer',
    rawRole: roleSlug,
    status: identityQueries.flag(row.is_active) ? 'Active' : 'Inactive',
    organizationId: row.org_uuid || null,
  };
}

function buildBuyerAccountProfile({ id, organizationId, companyName, contactPerson, email, phone, address, nowIso }) {
  const parts = parseAddressParts(address);
  return {
    id,
    userId: id,
    organizationId,
    companyName,
    organizationName: companyName,
    contactPerson,
    corporateEmail: email,
    mobileNumber: phone,
    street: parts.address1,
    address,
    city: parts.city,
    state: parts.state,
    pincode: '',
    country: 'India',
    status: ADMIN_ACCOUNT_MESSAGES.DEFAULT_BUYER_STATUS,
    isActive: true,
    subscriptionPlan: 'free_trial',
    remainingFreeRFQs: 3,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function buildVendorProfile({ id, organizationId, companyName, contactPerson, email, phone, address, nowIso }) {
  const parts = parseAddressParts(address);
  const categories = [ADMIN_ACCOUNT_MESSAGES.DEFAULT_VENDOR_CATEGORY];
  return {
    id,
    userId: id,
    organizationId,
    name: companyName || contactPerson,
    companyName: companyName || contactPerson,
    brandName: companyName,
    contactPerson,
    email,
    corporateEmail: email,
    phone,
    mobile: phone,
    location: address,
    address,
    city: parts.city,
    state: parts.state,
    country: 'India',
    majorCategory: categories[0],
    categories,
    minorCategories: [],
    status: ADMIN_ACCOUNT_MESSAGES.DEFAULT_VENDOR_STATUS,
    rating: 4.0,
    isActive: true,
    source: 'admin_control',
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function safeParseJson(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function executeAtomicStatements(operation, statements) {
  const d1 = getD1Client();
  if (d1) {
    const startedAt = Date.now();
    // Cloudflare D1 rejects explicit BEGIN TRANSACTION; execute atomically via db.batch([...]).
    const results = await d1Bridge.batchD1(d1, statements);
    logger.info('Atomic D1 batch executed for admin account control', {
      operation,
      statementCount: statements.length,
      durationMs: Date.now() - startedAt,
    }, 'ADMIN_ACCOUNTS');
    return results;
  }

  return pool.withTransaction(async (client) => {
    const results = [];
    for (const st of statements) {
      const res = await client.query(st.text, st.params);
      results.push(res);
    }
    return results;
  });
}

async function getLiveAdminCounts() {
  if (!pool.hasStorage()) {
    return { buyersCount: 0, vendorsCount: 0, allAccountsCount: 0, rfqsCount: 0 };
  }
  const result = await pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN lower(r.role_name) IN (${BUYER_ROLE_SQL_LIST}) THEN 1 ELSE 0 END), 0) AS buyers_count,
       COALESCE(SUM(CASE WHEN lower(r.role_name) IN (${VENDOR_ROLE_SQL_LIST}) THEN 1 ELSE 0 END), 0) AS vendors_count,
       (SELECT COUNT(*) FROM rfqs) AS rfqs_count
       FROM "user" u
       JOIN role r ON r.uuid = u.role_uuid`,
    [],
    { d1: true, useCache: true, tag: 'user', ttlMs: ADMIN_ACCOUNT_LIMITS.COUNTS_CACHE_TTL_MS }
  );
  const row = result.rows[0] || {};
  const buyersCount = Number(row.buyers_count || 0);
  const vendorsCount = Number(row.vendors_count || 0);
  const rfqsCount = Number(row.rfqs_count || 0);
  return {
    buyersCount,
    vendorsCount,
    allAccountsCount: buyersCount + vendorsCount,
    rfqsCount,
  };
}

function isPhoneSearchQuery(cleanSearch) {
  const digitsOnly = cleanSearch.replace(/\D/g, '');
  return digitsOnly.length >= ADMIN_ACCOUNT_LIMITS.PHONE_EXACT_MIN_DIGITS && /^[+\d\s()-]+$/.test(cleanSearch);
}

function buildAdminAccountSearchFilter(cleanSearch, params, { useUserSearchText = false } = {}) {
  if (!cleanSearch || cleanSearch.length < ADMIN_ACCOUNT_LIMITS.MIN_SEARCH_LENGTH) {
    return { hasFilter: false, pgClause: '', d1Clause: '', usesUserSearchText: false };
  }
  const digitsOnly = cleanSearch.replace(/\D/g, '');
  if (isPhoneSearchQuery(cleanSearch)) {
    const plusDigits = `+${digitsOnly}`;
    const last10 = identityQueries.canonicalPhoneDigits10(digitsOnly);
    const pDigitsStart = params.length + 1;
    const pDigitsEnd = params.length + 2;
    const pPlusStart = params.length + 3;
    const pPlusEnd = params.length + 4;
    params.push(digitsOnly, `${digitsOnly}\uffff`, plusDigits, `${plusDigits}\uffff`);

    const d1PhoneBranches = [
      `(u.phone >= $${pDigitsStart} AND u.phone < $${pDigitsEnd})`,
      `(u.phone >= $${pPlusStart} AND u.phone < $${pPlusEnd})`,
    ];
    if (digitsOnly.length === 10) {
      const plus91 = `+91${digitsOnly}`;
      const p91Start = params.length + 1;
      const p91End = params.length + 2;
      params.push(plus91, `${plus91}\uffff`);
      d1PhoneBranches.push(`(u.phone >= $${p91Start} AND u.phone < $${p91End})`);
    } else if (last10 && last10 !== digitsOnly) {
      const pLast10Start = params.length + 1;
      const pLast10End = params.length + 2;
      params.push(last10, `${last10}\uffff`);
      d1PhoneBranches.push(`(u.phone >= $${pLast10Start} AND u.phone < $${pLast10End})`);
    }

    if (useUserSearchText && last10) {
      const pNormalizedLast10 = params.length + 1;
      params.push(last10);
      d1PhoneBranches.push(`u.phone_last10 = $${pNormalizedLast10}`);
      d1PhoneBranches.push(`(u.phone_digits >= $${pDigitsStart} AND u.phone_digits < $${pDigitsEnd})`);
    }

    const pgLikeIdx = params.length + 1;
    params.push(`%${identityQueries.escapeSqlLikePattern(last10 || digitsOnly)}%`);
    return {
      hasFilter: true,
      usesUserSearchText: false,
      pgClause: `(regexp_replace(coalesce(u.phone, ''), '\\D', '', 'g') LIKE $${pgLikeIdx} ESCAPE '!')`,
      d1Clause: `(${d1PhoneBranches.join(' OR ')})`,
    };
  }

  if (useUserSearchText) {
    const termIdx = params.length + 1;
    params.push(cleanSearch);
    return {
      hasFilter: true,
      usesUserSearchText: true,
      pgClause: `(instr(lower(coalesce(u.email, '')), $${termIdx}) > 0)`,
      d1Clause: `(instr(s.search_text, $${termIdx}) > 0)`,
    };
  }

  const startIdx = params.length + 1;
  const endIdx = params.length + 2;
  const likeIdx = params.length + 3;
  const escapedSearch = identityQueries.escapeSqlLikePattern(cleanSearch);
  params.push(cleanSearch, `${cleanSearch}\uffff`, `%${escapedSearch}%`);
  if (cleanSearch.includes('@')) {
    return {
      hasFilter: true,
      usesUserSearchText: false,
      pgClause: `(lower(coalesce(u.email, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(u.username, '')) LIKE $${likeIdx} ESCAPE '!')`,
      d1Clause: cleanSearch.startsWith('@')
        ? `(lower(coalesce(u.email, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(u.username, '')) LIKE $${likeIdx} ESCAPE '!')`
        : `((u.email >= $${startIdx} COLLATE NOCASE AND u.email < $${endIdx} COLLATE NOCASE) OR (u.username >= $${startIdx} COLLATE NOCASE AND u.username < $${endIdx} COLLATE NOCASE) OR lower(coalesce(u.email, '')) LIKE $${likeIdx} ESCAPE '!')`,
    };
  }

  return {
    hasFilter: true,
    usesUserSearchText: false,
    pgClause: `(lower(coalesce(u.email, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(u.username, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(u.full_name, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(u.organization_name, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(o.organization_name, '')) LIKE $${likeIdx} ESCAPE '!')`,
    d1Clause: `(lower(coalesce(u.email, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(u.username, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(u.full_name, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(u.organization_name, '')) LIKE $${likeIdx} ESCAPE '!' OR lower(coalesce(o.organization_name, '')) LIKE $${likeIdx} ESCAPE '!')`,
  };
}

async function listAdminAccounts({
  role = 'all',
  search = '',
  sortBy = 'registerDate',
  sortOrder = 'desc',
  limit = null,
  offset = 0,
}) {
  const counts = await getLiveAdminCounts();

  const roleSqlList = role === 'buyer'
    ? BUYER_ROLE_SQL_LIST
    : role === 'vendor'
      ? VENDOR_ROLE_SQL_LIST
      : ALL_ROLE_SQL_LIST;

  const cleanSearch = String(search || '').trim().toLowerCase();
  const useUserSearchText =
    cleanSearch.length >= ADMIN_ACCOUNT_LIMITS.MIN_SEARCH_LENGTH &&
    hasD1Runtime() &&
    typeof userSearchTextQueries.isUserSearchTextReady === 'function'
      ? await userSearchTextQueries.isUserSearchTextReady().catch(() => false)
      : false;
  const params = [];
  const searchFilter = buildAdminAccountSearchFilter(cleanSearch, params, { useUserSearchText });
  const roleClause = `lower(r.role_name) IN (${roleSqlList})`;
  const pgWhereSql = searchFilter.hasFilter ? `${roleClause} AND ${searchFilter.pgClause}` : roleClause;
  const d1WhereSql = searchFilter.hasFilter ? `${roleClause} AND ${searchFilter.d1Clause}` : roleClause;

  let unfilteredTotal = counts.allAccountsCount;
  if (role === 'buyer') unfilteredTotal = counts.buyersCount;
  else if (role === 'vendor') unfilteredTotal = counts.vendorsCount;

  const numericLimit = Number(limit);
  let effectiveLimit;
  if (Number.isInteger(numericLimit) && numericLimit > 0) {
    effectiveLimit = Math.min(numericLimit, ADMIN_ACCOUNT_LIMITS.MAX_PAGE_LIMIT);
  } else if (searchFilter.hasFilter) {
    effectiveLimit = ADMIN_ACCOUNT_LIMITS.LARGE_DB_DEFAULT_PAGE_LIMIT;
  } else if (unfilteredTotal <= ADMIN_ACCOUNT_LIMITS.AUTO_FULL_RETURN_THRESHOLD) {
    effectiveLimit = Math.max(unfilteredTotal, 1);
  } else {
    effectiveLimit = ADMIN_ACCOUNT_LIMITS.LARGE_DB_DEFAULT_PAGE_LIMIT;
  }

  const safeOffset = Math.max(Number(offset) || 0, 0);
  const sortExpr = SORT_FIELD_SQL_MAP[sortBy] || SORT_FIELD_SQL_MAP.registerDate;
  const dir = sortOrder === 'asc' ? 'ASC' : 'DESC';

  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const queryParams = [...params, effectiveLimit, safeOffset];

  const selectWithWindowCount = searchFilter.hasFilter
    ? USER_ACCOUNT_SELECT.replace('FROM "user" u', ', COUNT(*) OVER() AS total_count\n    FROM "user" u')
    : USER_ACCOUNT_SELECT;
  const d1SelectSql = searchFilter.usesUserSearchText
    ? selectWithWindowCount.replace('FROM "user" u', `FROM ${userSearchTextQueries.USER_SEARCH_TEXT_FROM}`)
    : selectWithWindowCount;
  const d1OrderBy =
    searchFilter.usesUserSearchText && sortBy === 'registerDate'
      ? `s.created_ts ${dir}, s.user_uuid ASC`
      : `${sortExpr} ${dir}, u.uuid ASC`;

  const pgSql = `${selectWithWindowCount}
      WHERE ${pgWhereSql}
      ORDER BY ${sortExpr} ${dir}, u.uuid ASC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`;
  const d1Sql = `${d1SelectSql}
      WHERE ${d1WhereSql}
      ORDER BY ${d1OrderBy}
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

  const rowsRes = await pool.query(pgSql, queryParams, { d1: true, d1Text: d1Sql });

  const totalMatching = searchFilter.hasFilter
    ? (rowsRes.rows.length > 0 ? Number(rowsRes.rows[0].total_count ?? rowsRes.rows.length) : 0)
    : unfilteredTotal;

  const accounts = rowsRes.rows.map(mapAccountRow).filter(Boolean);
  return {
    accounts: accounts.map(({ rawRole: _rawRole, ...publicAccount }) => publicAccount),
    counts,
    totalMatching,
    hasMore: safeOffset + accounts.length < totalMatching,
  };
}

async function findAccountById(accountId) {
  if (!accountId || !pool.hasStorage()) return null;
  const rows = await pool.rows(
    `${USER_ACCOUNT_SELECT} WHERE u.uuid = $1 LIMIT 1`,
    [String(accountId)],
    { d1: true }
  );
  return mapAccountRow(rows[0]);
}

/**
 * Checks composite `(email, phone)` uniqueness against `idx_user_email_phone_unique`
 * (`0046_user_email_phone_composite_unique`), normalising phone formatting variants
 * (e.g. `9773750485`, `+919773750485`, `+91919773750485`) via canonical 10-digit matching.
 * - Same email + different phone -> returns no conflict (separate account allowed).
 * - Same phone + different email -> returns no conflict (separate account allowed).
 * - Same email + same phone      -> returns `{ emailConflict: true, phoneConflict: true }` (409).
 * Falls back to `findUserByEmail` only when `normalizedPhone` is empty.
 */
async function checkDuplicateEmailOrPhone(email, normalizedPhone) {
  if (!pool.hasStorage()) {
    return { emailConflict: false, phoneConflict: false, existingUser: null };
  }
  const cleanEmail = identityQueries.normalizeEmail(email);
  const cleanPhone = String(normalizedPhone || '').trim();
  const canonical10 = identityQueries.canonicalPhoneDigits10(cleanPhone);
  const canonicalE164 = canonical10.length === 10
    ? `${identityQueries.normalizePhone(canonical10)}`
    : cleanPhone;

  let existingUser = cleanPhone
    ? await identityQueries.findUserByEmailAndPhone(cleanEmail, cleanPhone)
    : await identityQueries.findUserByEmail(cleanEmail);
  if (!existingUser && cleanPhone && canonicalE164 && canonicalE164 !== cleanPhone) {
    existingUser = await identityQueries.findUserByEmailAndPhone(cleanEmail, canonicalE164);
  }
  if (!existingUser) {
    return { emailConflict: false, phoneConflict: false, existingUser: null };
  }
  return {
    emailConflict: true,
    phoneConflict: Boolean(cleanPhone),
    existingUser,
  };
}

async function resolveMasterIdsForRole(role) {
  const isBuyer = role === 'buyer';
  const roleName = isBuyer ? IDENTITY_MASTER_DATA.BUYER_ROLE_NAME : IDENTITY_MASTER_DATA.VENDOR_ROLE_NAME;
  const orgTypeName = isBuyer ? IDENTITY_MASTER_DATA.BUYER_ORG_TYPE : IDENTITY_MASTER_DATA.VENDOR_ORG_TYPE;
  const statusName = isBuyer ? IDENTITY_MASTER_DATA.BUYER_STATUS : IDENTITY_MASTER_DATA.VENDOR_STATUS;

  const [roleUuid, orgTypeUuid, statusUuid] = await Promise.all([
    identityQueries.resolveMasterUuid('role', 'role_name', roleName, true),
    identityQueries.resolveMasterUuid('org_types', 'type_name', orgTypeName),
    identityQueries.resolveMasterUuid('master_status', 'status', statusName),
  ]);

  if (!roleUuid || !orgTypeUuid || !statusUuid) {
    throw new Error(`Required master data for role "${role}" is missing.`);
  }
  return { roleUuid, orgTypeUuid, statusUuid };
}

function buildRevokeSessionStatements(userId, revokedAtMs) {
  const sentinelKey = `${authSessionQueries.USER_REVOKE_PREFIX}${userId}`;
  const isoRevoked = new Date(revokedAtMs).toISOString();
  const isoExpiry = new Date(revokedAtMs + 7 * 24 * 60 * 60 * 1000).toISOString();
  return [
    {
      text: 'DELETE FROM auth_revoked_tokens WHERE signature = $1',
      params: [sentinelKey],
    },
    {
      text: `INSERT INTO auth_revoked_tokens (signature, expires_at, revoked_at)
             VALUES ($1, $2, $3)`,
      params: [sentinelKey, isoExpiry, isoRevoked],
    },
  ];
}

async function invalidateAccountCaches() {
  queryCache.invalidate('user');
  queryCache.invalidate('buyer_accounts');
  queryCache.invalidate('vendors');
  queryCache.invalidate('vendor_stat_snapshots');
  queryCache.invalidate('rfqs');
  queryCache.invalidate('auth_revoked_tokens');
  try {
    const directoryKPIQueries = require('./directoryKPIQueries');
    if (typeof directoryKPIQueries.invalidateDirectoryKpiCache === 'function') {
      await directoryKPIQueries.invalidateDirectoryKpiCache();
    }
  } catch (err) {
    logger.warn('Failed to invalidate directory KPI cache during account mutation', { error: err }, 'ADMIN_ACCOUNTS');
  }
}

function extractParsedPhone10(parsed) {
  if (!parsed) return '';
  const candidate = parsed.mobileNumber || parsed.phone || parsed.mobile || '';
  return identityQueries.canonicalPhoneDigits10(candidate);
}

function rowMatchesNormalizedPhone(rawText, targetPhone10) {
  if (!targetPhone10) return true;
  const parsed = safeParseJson(rawText);
  if (!parsed) return false;
  const rowPhone10 = extractParsedPhone10(parsed);
  return !rowPhone10 || rowPhone10 === targetPhone10;
}

async function collectProfileIdsToClean({ accountId, email, phone, targetRole = null }) {
  const buyerIds = new Set(accountId ? [String(accountId)] : []);
  const vendorIds = new Set(accountId ? [String(accountId)] : []);
  const vendorRowById = new Map();
  const cleanEmail = identityQueries.normalizeEmail(email);
  const targetPhone10 = identityQueries.canonicalPhoneDigits10(phone);

  if (!pool.hasStorage() || !cleanEmail) {
    return { buyerIds: Array.from(buyerIds), vendorIds: Array.from(vendorIds), vendorRowsToClean: [] };
  }

  try {
    // Run sequentially on D1 to avoid concurrent bursts; use UNION on indexed columns so SQLite never picks SCAN vendors/buyer_accounts.
    const bRes = await pool.query(
      `SELECT id, raw FROM buyer_accounts WHERE id = $1
       UNION
       SELECT id, raw FROM buyer_accounts WHERE lower(corporate_email) = lower($2)`,
      [String(accountId || ''), cleanEmail],
      { d1: true }
    );
    const vRes = await pool.query(
      `SELECT id, status, created_at, raw FROM vendors WHERE id = $1
       UNION
       SELECT id, status, created_at, raw FROM vendors WHERE lower(email) = lower($2)`,
      [String(accountId || ''), cleanEmail],
      {
        d1: true,
        d1Text: `SELECT id, status, created_at, raw FROM vendors WHERE id = $1
       UNION
       SELECT id, status, created_at, raw FROM vendors WHERE email = $2 COLLATE NOCASE`,
      }
    );
    const candidateBuyerIds = [];
    const candidateVendorIds = [];
    const mismatchedPhoneVendorIds = new Set();
    for (const row of bRes?.rows || []) {
      if (!row?.id) continue;
      if (String(row.id) === String(accountId)) {
        buyerIds.add(String(row.id));
      } else if (rowMatchesNormalizedPhone(row.raw, targetPhone10)) {
        candidateBuyerIds.push(String(row.id));
      }
    }
    for (const row of vRes?.rows || []) {
      if (!row?.id) continue;
      const rowId = String(row.id);
      vendorRowById.set(rowId, row);
      if (rowId === String(accountId)) {
        vendorIds.add(rowId);
      } else if (rowMatchesNormalizedPhone(row.raw, targetPhone10)) {
        candidateVendorIds.push(rowId);
      } else if (targetRole === 'vendor') {
        // vendors.email is UNIQUE: clean unowned catalog/orphan rows with the same email even if raw.phone differs.
        candidateVendorIds.push(rowId);
        mismatchedPhoneVendorIds.add(rowId);
      }
    }
    const candidateIds = Array.from(new Set([...candidateBuyerIds, ...candidateVendorIds]));
    let ownedByOtherUsers = new Set();
    if (candidateIds.length > 0 && candidateIds.length <= 100) {
      const placeholders = candidateIds.map((_, idx) => `$${idx + 1}`).join(', ');
      const ownedRes = await pool.query(
        `SELECT uuid FROM "user" WHERE uuid IN (${placeholders}) AND uuid <> $${candidateIds.length + 1}`,
        [...candidateIds, String(accountId || '')],
        { d1: true }
      );
      ownedByOtherUsers = new Set((ownedRes?.rows || []).map((r) => String(r.uuid)));
    }
    let otherUserPhonesForEmail = new Set();
    if (mismatchedPhoneVendorIds.size > 0) {
      const siblingUsersRes = await pool.query(
        'SELECT uuid, phone FROM "user" WHERE lower(email) = lower($1) AND uuid <> $2 LIMIT 50',
        [cleanEmail, String(accountId || '')],
        {
          d1: true,
          d1Text: 'SELECT uuid, phone FROM "user" WHERE email = $1 COLLATE NOCASE AND uuid <> $2 LIMIT 50',
        }
      );
      otherUserPhonesForEmail = new Set(
        (siblingUsersRes?.rows || [])
          .map((r) => identityQueries.canonicalPhoneDigits10(r.phone))
          .filter(Boolean)
      );
    }
    for (const id of candidateBuyerIds) {
      if (!ownedByOtherUsers.has(id)) buyerIds.add(id);
    }
    for (const id of candidateVendorIds) {
      if (ownedByOtherUsers.has(id)) continue;
      if (mismatchedPhoneVendorIds.has(id) && otherUserPhonesForEmail.size > 0) {
        const rowPhone10 = extractParsedPhone10(safeParseJson(vendorRowById.get(id)?.raw));
        if (rowPhone10 && otherUserPhonesForEmail.has(rowPhone10)) continue;
      }
      vendorIds.add(id);
    }
  } catch (err) {
    logger.warn('Failed to collect stale profile IDs before admin account mutation', {
      accountId,
      email: cleanEmail,
      error: err?.message || String(err),
    }, 'ADMIN_ACCOUNTS');
  }

  const finalVendorIds = Array.from(vendorIds);
  const vendorRowsToClean = finalVendorIds.map((id) => vendorRowById.get(id)).filter(Boolean);
  return { buyerIds: Array.from(buyerIds), vendorIds: finalVendorIds, vendorRowsToClean };
}

async function applyRemovedVendorSnapshotDeltas(vendorRows = []) {
  for (const row of vendorRows) {
    const parsed = safeParseJson(row?.raw) || {};
    const plan = String(parsed.subscriptionPlan || parsed.subscribedPlan || parsed.plan || '').toLowerCase().trim();
    const isSub = parsed.isSubscribed === true || parsed.isSubscribed === 'true' || parsed.isSubscribed === 1
      || Boolean(plan && !['none', 'free', 'free_tier', 'free_trial', 'premium', ''].includes(plan));
    const isBuyerUploaded = parsed.source === 'buyer_uploaded' || Boolean(parsed.buyerId || parsed.buyerAccountId);
    const upperStatus = String(row?.status || parsed.status || '').toUpperCase();
    const isVerified = upperStatus.includes('ACTIVE') || upperStatus.includes('VERIFIED');
    await vendorStatSnapshotQueries.adjustVendorTotalsSnapshot({
      deltaTotal: -1,
      deltaSubscription: isSub ? -1 : 0,
      deltaNetwork: isBuyerUploaded ? 0 : -1,
      deltaBuyerUploaded: isBuyerUploaded ? -1 : 0,
      deltaVerifiedActive: isVerified ? -1 : 0,
      createdAt: row?.created_at || parsed.createdAt || null,
    });
  }
}

function buildRoleProfileStatements({
  targetRole,
  accountId,
  email,
  buyerProfile,
  vendorProfile,
  nowIso,
  activeFalseSql,
  buyerIdsToDelete = [accountId],
  vendorIdsToDelete = [accountId],
}) {
  const uniqueVendorIds = Array.from(new Set(vendorIdsToDelete.filter(Boolean)));
  const buyerDeletes = Array.from(new Set(buyerIdsToDelete.filter(Boolean))).map((id) => ({
    text: 'DELETE FROM buyer_accounts WHERE id = $1',
    params: [id],
  }));
  const vendorCategoryDeletes = uniqueVendorIds.map((id) => ({
    text: 'DELETE FROM vendor_categories_indexed WHERE vendor_id = $1',
    params: [id],
  }));
  const vendorDeletes = uniqueVendorIds.map((id) => ({
    text: 'DELETE FROM vendors WHERE id = $1',
    params: [id],
  }));

  if (targetRole === 'vendor') {
    const normalizedVendorEmail = email ? String(email).trim().toLowerCase() : null;
    return [
      ...buyerDeletes,
      ...vendorCategoryDeletes,
      ...vendorDeletes,
      {
        text: `INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
               VALUES ($1, $2, $3, $4, $5, $6, $6, $7)
               ON CONFLICT (email) DO NOTHING`,
        params: [
          vendorProfile.id,
          normalizedVendorEmail,
          vendorProfile.majorCategory,
          vendorProfile.status,
          vendorProfile.source,
          nowIso,
          JSON.stringify(vendorProfile),
        ],
      },
    ];
  }

  return [
    ...vendorCategoryDeletes,
    ...vendorDeletes,
    ...buyerDeletes,
    {
      text: `INSERT INTO buyer_accounts (id, corporate_email, status, is_active, created_at, updated_at, raw)
             VALUES ($1, $2, $3, ${hasD1Runtime() ? '1' : 'true'}, $4, $4, $5)`,
      params: [
        buyerProfile.id,
        email,
        buyerProfile.status,
        nowIso,
        JSON.stringify(buyerProfile),
      ],
    },
  ];
}

async function createAdminAccount({ role, email, phone, companyName, name, address, password }, actorEmail = 'admin') {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const normalizedPhone = identityQueries.normalizePhone(phone);
  const resolvedCompanyName = deriveCompanyName(cleanEmail, companyName);
  const resolvedName = String(name || cleanEmail.split('@')[0]).trim();
  const resolvedAddress = String(address || '').trim();
  const addressParts = parseAddressParts(resolvedAddress);
  const resolvedPassword = String(password || '').trim() || `Temp@${crypto.randomInt(100000, 999999)}`;
  const nowIso = new Date().toISOString();
  const userUuid = crypto.randomUUID();
  const orgUuid = crypto.randomUUID();
  const uniqueId = identityQueries.buildUniqueId();
  const companyId = identityQueries.buildCompanyId(resolvedCompanyName);

  const { roleUuid, orgTypeUuid, statusUuid } = await resolveMasterIdsForRole(role);
  const isD1 = hasD1Runtime();
  const activeTrueSql = isD1 ? '1' : 'true';
  const activeFalseSql = isD1 ? '0' : 'false';

  const buyerProfile = role === 'buyer'
    ? buildBuyerAccountProfile({
        id: userUuid,
        organizationId: orgUuid,
        companyName: resolvedCompanyName,
        contactPerson: resolvedName,
        email: cleanEmail,
        phone: normalizedPhone,
        address: resolvedAddress,
        nowIso,
      })
    : null;

  const vendorProfile = role === 'vendor'
    ? buildVendorProfile({
        id: userUuid,
        organizationId: orgUuid,
        companyName: resolvedCompanyName,
        contactPerson: resolvedName,
        email: cleanEmail,
        phone: normalizedPhone,
        address: resolvedAddress,
        nowIso,
      })
    : null;

  const resolvedPhoneColumns = identityQueries.deriveUserPhoneColumns(normalizedPhone);
  const statements = [
    {
      text: `INSERT INTO organization
               (uuid, organization_name, email, organization_phonenumber, contact_person,
                address1, city, state, country, org_type_uuid, client_status_uuid,
                self_client, source_type, company_id, gmt_name, bfs_name,
                is_india, upgrade_days, rfq_credits, rfq_used_count, quote_submitted,
                created_by, created_ts, last_modified_by, last_modified_ts)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                     ${activeTrueSql}, $12, $13, $14, $15,
                     ${activeTrueSql}, 0, 0, 0, 0,
                     $16, $17, $16, $17)`,
      params: [
        orgUuid,
        resolvedCompanyName,
        cleanEmail,
        normalizedPhone,
        resolvedName,
        addressParts.address1,
        addressParts.city,
        addressParts.state,
        'India',
        orgTypeUuid,
        statusUuid,
        IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
        companyId,
        IDENTITY_MASTER_DATA.DEFAULT_GMT_PLAN,
        IDENTITY_MASTER_DATA.DEFAULT_BFS_PLAN,
        actorEmail,
        nowIso,
      ],
    },
    {
      text: `INSERT INTO "user"
               (uuid, username, email, password, full_name, first_name, phone, phone_digits, phone_last10,
                organization_name, org_uuid, role_uuid, client_status_uuid, unique_id,
                is_active, is_approved, self_client, reset_password,
                is_web_app, is_whats_app, is_bot,
                source_type, verification_status, created_by, created_ts, last_modified_by, last_modified_ts)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                     $10, $11, $12, $13, $14,
                     ${activeTrueSql}, ${activeTrueSql}, ${activeFalseSql}, ${activeFalseSql},
                     ${activeTrueSql}, ${activeFalseSql}, ${activeFalseSql},
                     $15, $16, $17, $18, $17, $18)`,
      params: [
        userUuid,
        cleanEmail,
        cleanEmail,
        resolvedPassword,
        resolvedName,
        resolvedName,
        normalizedPhone,
        resolvedPhoneColumns.phoneDigits,
        resolvedPhoneColumns.phoneLast10,
        resolvedCompanyName,
        orgUuid,
        roleUuid,
        statusUuid,
        uniqueId,
        IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
        IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
        actorEmail,
        nowIso,
      ],
    },
  ];

  const idsToClean = await collectProfileIdsToClean({
    accountId: userUuid,
    email: cleanEmail,
    phone: normalizedPhone,
    targetRole: role,
  });

  statements.push(
    ...buildRoleProfileStatements({
      targetRole: role,
      accountId: userUuid,
      email: cleanEmail,
      buyerProfile,
      vendorProfile,
      nowIso,
      activeFalseSql,
      buyerIdsToDelete: idsToClean.buyerIds,
      vendorIdsToDelete: idsToClean.vendorIds,
    })
  );

  await executeAtomicStatements('createAdminAccount', statements);
  if (Array.isArray(idsToClean.vendorRowsToClean) && idsToClean.vendorRowsToClean.length > 0) {
    await applyRemovedVendorSnapshotDeltas(idsToClean.vendorRowsToClean);
  }
  await invalidateAccountCaches();

  const createdAccount = {
    id: userUuid,
    companyName: resolvedCompanyName,
    name: resolvedName,
    email: cleanEmail,
    phone: normalizedPhone,
    password: resolvedPassword,
    address: resolvedAddress,
    registerDate: nowIso,
    role,
    status: 'Active',
    organizationId: orgUuid,
  };

  return {
    account: createdAccount,
    buyerProfile,
    vendorProfile,
    temporaryPassword: resolvedPassword,
  };
}

async function convertAdminAccountRole({ account, targetRole, actorEmail }) {
  const { roleUuid, orgTypeUuid, statusUuid } = await resolveMasterIdsForRole(targetRole);
  const nowIso = new Date().toISOString();
  const revokedAtMs = Date.now();

  let existingSourceRaw = null;
  if (targetRole === 'vendor') {
    const existingRows = await pool.rows(
      `SELECT raw FROM (
         SELECT raw, 0 AS prio FROM buyer_accounts WHERE id = $1
         UNION ALL
         SELECT raw, 1 AS prio FROM buyer_accounts WHERE lower(corporate_email) = lower($2)
       ) sub ORDER BY sub.prio ASC LIMIT 1`,
      [account.id, account.email],
      { d1: true }
    );
    existingSourceRaw = safeParseJson(existingRows[0]?.raw);
  } else {
    const existingRows = await pool.rows(
      `SELECT raw FROM (
         SELECT raw, 0 AS prio FROM vendors WHERE id = $1
         UNION ALL
         SELECT raw, 1 AS prio FROM vendors WHERE lower(email) = lower($2)
       ) sub ORDER BY sub.prio ASC LIMIT 1`,
      [account.id, account.email],
      {
        d1: true,
        d1Text: `SELECT raw FROM (
         SELECT raw, 0 AS prio FROM vendors WHERE id = $1
         UNION ALL
         SELECT raw, 1 AS prio FROM vendors WHERE email = $2 COLLATE NOCASE
       ) sub ORDER BY sub.prio ASC LIMIT 1`,
      }
    );
    existingSourceRaw = safeParseJson(existingRows[0]?.raw);
  }

  const companyName = account.companyName || existingSourceRaw?.companyName || existingSourceRaw?.organizationName || deriveCompanyName(account.email);
  const contactName = account.name || existingSourceRaw?.contactPerson || account.email.split('@')[0];
  const phone = account.phone || existingSourceRaw?.phone || existingSourceRaw?.mobileNumber || '';
  const address = account.address || existingSourceRaw?.address || existingSourceRaw?.street || '';

  const isD1 = hasD1Runtime();
  const activeTrueSql = isD1 ? '1' : 'true';
  const activeFalseSql = isD1 ? '0' : 'false';

  const buyerProfile = targetRole === 'buyer'
    ? buildBuyerAccountProfile({
        id: account.id,
        organizationId: account.organizationId,
        companyName,
        contactPerson: contactName,
        email: account.email,
        phone,
        address,
        nowIso,
      })
    : null;

  const vendorProfile = targetRole === 'vendor'
    ? buildVendorProfile({
        id: account.id,
        organizationId: account.organizationId,
        companyName,
        contactPerson: contactName,
        email: account.email,
        phone,
        address,
        nowIso,
      })
    : null;

  const phoneColumns = identityQueries.deriveUserPhoneColumns(phone);
  const cleanAccountEmail = String(account.email || '').trim();
  const cleanPhoneLast10 = String(phoneColumns.phoneLast10 || '').trim();
  const statements = [
    {
      text: `UPDATE "user"
                SET role_uuid = $1,
                    client_status_uuid = $2,
                    phone_digits = coalesce(nullif($6, ''), phone_digits),
                    phone_last10 = coalesce(nullif($7, ''), phone_last10),
                    is_active = ${activeTrueSql},
                    is_approved = ${activeTrueSql},
                    last_modified_by = $3,
                    last_modified_ts = $4
              WHERE uuid = $5`,
      params: [roleUuid, statusUuid, actorEmail, nowIso, account.id, phoneColumns.phoneDigits, cleanPhoneLast10],
    },
  ];
  if (cleanAccountEmail && cleanPhoneLast10) {
    statements.push({
      text: `UPDATE "user"
                SET role_uuid = $1,
                    client_status_uuid = $2,
                    is_active = ${activeTrueSql},
                    is_approved = ${activeTrueSql},
                    last_modified_by = $3,
                    last_modified_ts = $4
              WHERE lower(username) = lower($5)
                AND phone_last10 = $6
                AND uuid <> $7`,
      params: [roleUuid, statusUuid, actorEmail, nowIso, cleanAccountEmail, cleanPhoneLast10, account.id],
    });
  }

  if (account.organizationId) {
    statements.push({
      text: `UPDATE organization
                SET org_type_uuid = $1,
                    last_modified_by = $2,
                    last_modified_ts = $3
              WHERE uuid = $4
                AND NOT EXISTS (
                  SELECT 1 FROM "user" u2
                  WHERE u2.org_uuid = $4
                    AND u2.uuid <> $5
                )`,
      params: [orgTypeUuid, actorEmail, nowIso, account.organizationId, account.id],
    });
  }

  const idsToClean = await collectProfileIdsToClean({
    accountId: account.id,
    email: account.email,
    phone,
    targetRole,
  });

  statements.push(
    ...buildRoleProfileStatements({
      targetRole,
      accountId: account.id,
      email: account.email,
      buyerProfile,
      vendorProfile,
      nowIso,
      activeFalseSql,
      buyerIdsToDelete: idsToClean.buyerIds,
      vendorIdsToDelete: idsToClean.vendorIds,
    }),
    ...buildRevokeSessionStatements(account.id, revokedAtMs)
  );

  await executeAtomicStatements('convertAdminAccountRole', statements);
  if (Array.isArray(idsToClean.vendorRowsToClean) && idsToClean.vendorRowsToClean.length > 0) {
    await applyRemovedVendorSnapshotDeltas(idsToClean.vendorRowsToClean);
  }
  authSessionQueries.markUserSessionsRevokedInMemory(account.id, revokedAtMs);
  await invalidateAccountCaches();

  return {
    account: {
      id: account.id,
      companyName,
      name: contactName,
      email: account.email,
      phone,
      password: account.password != null ? String(account.password) : '',
      address,
      registerDate: account.registerDate,
      role: targetRole,
      status: 'Active',
      organizationId: account.organizationId || null,
    },
    buyerProfile,
    vendorProfile,
    previousRole: account.role,
  };
}

async function deleteAdminAccount({ account }) {
  const revokedAtMs = Date.now();
  const idsToClean = await collectProfileIdsToClean({
    accountId: account.id,
    email: account.email,
    phone: account.phone,
  });
  const uniqueVendorIds = Array.from(new Set(idsToClean.vendorIds.filter(Boolean)));
  const statements = [
    ...idsToClean.buyerIds.map((id) => ({
      text: 'DELETE FROM buyer_accounts WHERE id = $1',
      params: [id],
    })),
    ...uniqueVendorIds.map((id) => ({
      text: 'DELETE FROM vendor_categories_indexed WHERE vendor_id = $1',
      params: [id],
    })),
    ...uniqueVendorIds.map((id) => ({
      text: 'DELETE FROM vendors WHERE id = $1',
      params: [id],
    })),
    {
      text: 'DELETE FROM "user" WHERE uuid = $1',
      params: [account.id],
    },
    ...buildRevokeSessionStatements(account.id, revokedAtMs),
  ];

  await executeAtomicStatements('deleteAdminAccount', statements);
  if (Array.isArray(idsToClean.vendorRowsToClean) && idsToClean.vendorRowsToClean.length > 0) {
    await applyRemovedVendorSnapshotDeltas(idsToClean.vendorRowsToClean);
  }
  authSessionQueries.markUserSessionsRevokedInMemory(account.id, revokedAtMs);
  await invalidateAccountCaches();

  return {
    removedId: account.id,
    removedEmail: account.email,
    removedRole: account.role,
  };
}

module.exports = {
  BUYER_ROLE_NAMES,
  VENDOR_ROLE_NAMES,
  ALL_MANAGED_ROLE_NAMES,
  mapRoleToPortalSlug,
  formatAccountAddress,
  parseAddressParts,
  deriveCompanyName,
  mapAccountRow,
  buildBuyerAccountProfile,
  buildVendorProfile,
  getLiveAdminCounts,
  listAdminAccounts,
  findAccountById,
  checkDuplicateEmailOrPhone,
  createAdminAccount,
  convertAdminAccountRole,
  deleteAdminAccount,
};
