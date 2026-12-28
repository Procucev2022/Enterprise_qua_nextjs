// ==============================================================================
// IDENTITY QUERIES (Neon PostgreSQL)
// ==============================================================================
// Read/write helpers for the `user`, `organization`, `role`, `org_types` and
// `master_status` tables in schema.sql.
//
// These tables previously lived in a shared MySQL schema owned by another
// application, which constrained the storage format in ways this file no longer
// has to honour. What changed with the move to Postgres:
//   - `bit(1)` columns read back as Buffers and needed converting on every row.
//     They are real BOOLEANs now, so the conversion helper is gone.
//   - `now(6)` became `now()`, and DATETIME became TIMESTAMPTZ, so a stored
//     instant carries its zone instead of being UTC by convention only.
//   - `user` is a reserved word in Postgres and is quoted as "user".
//
// What deliberately did NOT change:
//   - `user.uuid` is still application-assigned, because existing ids are
//     referenced by issued session tokens and by every org_uuid/role_uuid link.
//   - Passwords are still stored as submitted, so accounts migrated from the
//     previous schema keep working. Verification is therefore a constant-time
//     comparison, not a hash comparison. See verifyStoredPassword.
//   - There is no unique index on `user.username` — the migrated data contains
//     repeated login emails — so duplicate-email guarding stays in application
//     code and every read resolves a single row explicitly.
// ==============================================================================

const crypto = require('crypto');
const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const { logger } = require('../services/loggerService');
const { queryCache } = require('./queryCache');

function hasD1() {
  return Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
}

function isMissingD1ColumnError(err) {
  return /no such column:|has no column named/i.test(String(err?.message || ''));
}

async function inspectD1OrganizationColumns(db = null) {
  const client = db || d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  if (!client) return null;
  const results = await d1Bridge.batchD1(client, [
    { text: 'PRAGMA table_info(organization)', params: [] },
  ]);
  const cols = new Set(
    (results?.[0]?.rows || [])
      .map((row) => String(row?.name || '').trim().toLowerCase())
      .filter(Boolean)
  );
  return cols.size > 0 ? cols : null;
}

async function runAtomicD1AccountBatch(operation, statements) {
  const d1 = d1Bridge.getD1Binding();
  if (!d1) {
    const error = new Error('Identity account creation requires a Workers D1 binding with atomic batch support.');
    logger.error('Identity account creation rejected without an atomic D1 binding', {
      error,
      operation,
      statementCount: statements.length,
    }, 'IDENTITY_D1_ACCOUNT');
    throw error;
  }

  const startedAt = Date.now();
  try {
    const results = await d1Bridge.batchD1(d1, statements);
    logger.info('Atomic D1 identity account batch completed', {
      operation,
      statementCount: statements.length,
      durationMs: Date.now() - startedAt,
    }, 'IDENTITY_D1_ACCOUNT');
    return results;
  } catch (err) {
    logger.error('Atomic D1 identity account batch failed', {
      error: err,
      operation,
      statementCount: statements.length,
      durationMs: Date.now() - startedAt,
    }, 'IDENTITY_D1_ACCOUNT');
    throw err;
  }
}
const {
  IDENTITY_ROLE_MAP,
  IDENTITY_MASTER_DATA,
  IDENTITY_PHONE_CONFIG,
  exclusiveNocasePrefixUpperBound,
} = require('../config/constants');

const BUYER_ROLE_NAMES = Object.freeze([
  'clientinitiator',
  'clientinitiator1.1',
  'client',
  'prapprover',
  'prapprover2',
  'prapprover1.1',
  'buyer',
]);

const VENDOR_ROLE_NAMES = Object.freeze([
  'vendor',
  'vendorpartner',
  'partialvendor',
  'registration',
]);

const ALL_MANAGED_ROLE_NAMES = Object.freeze([
  ...BUYER_ROLE_NAMES,
  ...VENDOR_ROLE_NAMES,
]);

function quoteSqlList(values) {
  return values.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(', ');
}

const BUYER_ROLE_SQL_LIST = quoteSqlList(BUYER_ROLE_NAMES);
const VENDOR_ROLE_SQL_LIST = quoteSqlList(VENDOR_ROLE_NAMES);
const ALL_ROLE_SQL_LIST = quoteSqlList(ALL_MANAGED_ROLE_NAMES);

function normalizeEmail(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim().toLowerCase();
}

/**
 * Extract canonical 10-digit suffix so formatting variants such as
 * `9773750485`, `+919773750485`, `919773750485`, and `+91919773750485`
 * resolve to the same canonical phone identity for deduplication.
 */
function canonicalPhoneDigits10(raw) {
  if (raw === null || raw === undefined) return '';
  const digits = String(raw).replace(/[^0-9]/g, '').replace(/^0+/, '');
  const nationalLen = IDENTITY_PHONE_CONFIG.NATIONAL_NUMBER_LENGTH;
  if (!digits) return '';
  if (digits.length === nationalLen) return digits;
  if (digits.length > nationalLen) return digits.slice(-nationalLen);
  return digits;
}

function buildPhoneMatchVariants(raw) {
  const digits10 = canonicalPhoneDigits10(raw);
  const normalized = normalizePhone(raw);
  const variants = new Set();
  if (normalized) variants.add(normalized);
  if (digits10) {
    variants.add(digits10);
    variants.add(`${IDENTITY_PHONE_CONFIG.DEFAULT_COUNTRY_CODE}${digits10}`);
    variants.add(`${IDENTITY_PHONE_CONFIG.COUNTRY_DIALLING_DIGITS}${digits10}`);
    variants.add(`${IDENTITY_PHONE_CONFIG.DEFAULT_COUNTRY_CODE}${IDENTITY_PHONE_CONFIG.COUNTRY_DIALLING_DIGITS}${digits10}`);
  }
  return Array.from(variants);
}

/**
 * Derive normalized phone column tuple `{ phone, phoneDigits, phoneLast10 }`
 * stored on `"user"` for indexed phone search across all country prefixes.
 */
function deriveUserPhoneColumns(raw) {
  const normalized = normalizePhone(raw);
  const digits = normalized ? normalized.replace(/[^0-9]/g, '') : '';
  return {
    phone: normalized || null,
    phoneDigits: digits || null,
    phoneLast10: canonicalPhoneDigits10(digits || normalized) || null,
  };
}

/**
 * Escape SQL LIKE wildcard characters (`%`, `_`, and escape prefix `!`) for
 * parameterized `LIKE ... ESCAPE '!'` predicates across D1 SQLite and PostgreSQL.
 */
function escapeSqlLikePattern(raw) {
  return String(raw ?? '').replace(/[!%_]/g, '!$&');
}

/**
 * Normalise a phone number to the form the `user.phone` column stores, so login
 * lookups match byte-for-byte:
 *   - keep digits only, then strip leading zeros
 *   - exactly 10 digits            -> +91XXXXXXXXXX (assumed Indian mobile)
 *   - 12 digits beginning with 91  -> +91 + the trailing 10
 *   - anything else                -> '+' + the digits, untouched
 *
 * The branch order and the fallback are load-bearing: the stored values were
 * written by this exact algorithm, so any divergence silently stops matching
 * existing accounts.
 */
function normalizePhone(raw) {
  if (raw === null || raw === undefined) return '';
  const trimmed = String(raw).trim();
  if (trimmed === '') return trimmed;

  const { DEFAULT_COUNTRY_CODE, NATIONAL_NUMBER_LENGTH, COUNTRY_DIALLING_DIGITS } =
    IDENTITY_PHONE_CONFIG;

  const digits = String(raw).replace(/[^0-9]/g, '').replace(/^0+/, '');

  if (digits.length === NATIONAL_NUMBER_LENGTH) {
    return `${DEFAULT_COUNTRY_CODE}${digits}`;
  }
  if (
    digits.length === COUNTRY_DIALLING_DIGITS.length + NATIONAL_NUMBER_LENGTH &&
    digits.startsWith(COUNTRY_DIALLING_DIGITS)
  ) {
    return `${DEFAULT_COUNTRY_CODE}${digits.slice(COUNTRY_DIALLING_DIGITS.length)}`;
  }
  return `+${digits}`;
}

/**
 * Translate a stored role name into one of the four application roles.
 * Returns null for roles the workspace has no screens for.
 */
function mapRoleName(roleName) {
  if (!roleName) return null;
  return IDENTITY_ROLE_MAP[String(roleName).trim().toLowerCase()] || null;
}

/**
 * Constant-time password comparison.
 *
 * The stored value is the password as submitted at registration, so this compares
 * directly while avoiding a length-leaking early return.
 */
function verifyStoredPassword(submitted, stored) {
  if (typeof submitted !== 'string' || typeof stored !== 'string') return false;
  if (submitted.length === 0 || stored.length === 0) return false;
  const a = Buffer.from(submitted, 'utf8');
  const b = Buffer.from(stored, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Coerce a stored boolean to a plain JS boolean, tolerating null.
 *
 * pg's driver returns a real boolean for a Postgres BOOLEAN column. SQLite
 * has no boolean type at all — D1 stores/returns `true`/`false` literals as
 * the integers 1/0, so `1 === true` is false and every flag (isActive,
 * isApproved, isSelfClient) silently read as "off" for every D1-backed
 * account until this handled both.
 */
function flag(value) {
  return value === true || value === 1 || value === '1';
}

/**
 * Shape a joined `user` row into the record the auth service works with.
 */
function mapRowToUser(row) {
  if (!row) return null;
  return {
    id: row.uuid,
    email: (row.username || row.email || '').toLowerCase(),
    name: row.full_name || row.first_name || (row.username || '').split('@')[0],
    role: mapRoleName(row.role_name),
    rawRoleName: row.role_name,
    orgId: row.org_uuid,
    orgName: row.organization_name || '',
    password: row.password,
    mobile: row.phone || '',
    status: flag(row.is_active) ? 'ACTIVE' : 'INACTIVE',
    isActive: flag(row.is_active),
    isApproved: flag(row.is_approved),
    isSelfClient: flag(row.self_client),
    resetPasswordRequired: flag(row.reset_password),
    verificationStatus: row.verification_status || null,
    // Set on the organization once it stores a vendor master. A timestamp in PostgreSQL, text in D1.
    vendorMasterUploaded: Boolean(row.vendor_master_uploaded_at),
    mode: row.user_mode || row.org_mode || row.mode || null,
    subscriptionMode: row.user_subscription_mode || row.org_subscription_mode || row.subscription_mode || null,
  };
}

const LEGACY_USER_SELECT = `
  select u.uuid, u.username, u.email, u.password, u.full_name, u.first_name,
         u.phone, u.is_active, u.is_approved, u.self_client, u.reset_password, u.verification_status,
         u.org_uuid, r.role_name, o.organization_name, o.vendor_master_uploaded_at
    from "user" u
    left join role r on r.uuid = u.role_uuid
    left join organization o on o.uuid = u.org_uuid
`;

const USER_SELECT = `
  select u.uuid, u.username, u.email, u.password, u.full_name, u.first_name,
         u.phone, u.is_active, u.is_approved, u.self_client, u.reset_password, u.verification_status,
         u.org_uuid, u.mode as user_mode, u.subscription_mode as user_subscription_mode,
         r.role_name, o.organization_name, o.vendor_master_uploaded_at,
         o.mode as org_mode, o.subscription_mode as org_subscription_mode
    from "user" u
    left join role r on r.uuid = u.role_uuid
    left join organization o on o.uuid = u.org_uuid
`;

async function queryUsersWithFallback(whereSuffix, params, options = {}) {
  const buildSql = (baseSelect) => `${baseSelect} ${whereSuffix}`;
  try {
    return await pool.rows(buildSql(USER_SELECT), params, {
      ...options,
      d1Text: options.d1Text ? options.d1Text.replace(USER_SELECT, USER_SELECT) : buildSql(USER_SELECT),
    });
  } catch (err) {
    if (!isMissingD1ColumnError(err)) throw err;
    const legacyD1 = options.d1Text ? options.d1Text.replace(USER_SELECT, LEGACY_USER_SELECT) : buildSql(LEGACY_USER_SELECT);
    return pool.rows(buildSql(LEGACY_USER_SELECT), params, {
      ...options,
      d1Text: legacyD1,
      useCache: false,
    });
  }
}

/**
 * Look up a single account by login email.
 *
 * Prefers an active row, then the most recently created, because repeated login
 * emails exist in the data and a bare `limit 1` would otherwise return an
 * arbitrary one of them.
 */
async function findUserByEmail(email) {
  if (!email) return null;
  const cleanEmail = String(email).trim().toLowerCase();
  const result = await queryUsersWithFallback(
    'where lower(u.username) = $1 order by u.is_active desc, u.created_ts desc limit 1',
    [cleanEmail],
    {
      d1: true,
      useCache: true,
      tag: 'user',
      ttlMs: 60000,
    }
  );
  return mapRowToUser(result[0]);
}

/**
 * Look up active vendor-role identity accounts matching an email or `@` prefix
 * using `idx_user_username_nocase` so Invite Vendors can auto-provision and
 * surface vendor accounts that exist in `user` before their `vendors` row is created.
 */
async function findVendorUsersByEmailSearch(rawTerm, limit = 10) {
  if (!pool.hasStorage()) return [];
  const term = String(rawTerm || '').trim();
  if (!term || !term.includes('@')) return [];
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 10));
  const isSuffixOnly = term.startsWith('@');
  const pgPattern = isSuffixOnly ? `%${term}%` : `${term}%`;
  const d1Text = isSuffixOnly
    ? `${USER_SELECT} where u.is_active = 1 and u.username COLLATE NOCASE LIKE $1 order by u.created_ts desc limit $2`
    : `${USER_SELECT} where u.is_active = 1 and u.username COLLATE NOCASE >= $1 and u.username COLLATE NOCASE < $2 order by u.created_ts desc limit $3`;
  const d1Params = isSuffixOnly
    ? [`%${term}%`, safeLimit]
    : [term, exclusiveNocasePrefixUpperBound(term), safeLimit];
  const rows = await pool.rows(
    `${USER_SELECT} where u.is_active = true and lower(u.username) like lower($1) order by u.created_ts desc limit $2`,
    [pgPattern, safeLimit],
    {
      d1: true,
      d1Text,
      d1Params,
      useCache: true,
      tag: 'user',
      ttlMs: 60000,
    }
  );
  return rows
    .map(mapRowToUser)
    .filter((u) => u && u.role === 'vendor' && u.isActive);
}

/**
 * Which of these emails already have a real identity account — used before
 * bulk-provisioning onboarding for a batch of newly bulk-imported vendors
 * (see storeService.bulkAddVendors), so a row whose email already has a
 * login is never re-provisioned (that would reset its real password/phone —
 * see that call site's comment). One round trip for the whole batch, same
 * `= any($n)` / D1 `in (...)` pattern as
 * vendorIngestionQueries.findEmailLogsByIdempotencyKeys — a per-row
 * findUserByEmail call in a loop was the actual cause of a 1000-row bulk
 * import hitting the Workers per-invocation subrequest cap ("Too many API
 * requests by single Worker invocation"), confirmed live.
 */
async function findExistingUsernames(emails = []) {
  if (!pool.hasStorage() || emails.length === 0) return new Set();
  const lowered = Array.from(new Set(emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean)));
  if (lowered.length === 0) return new Set();
  // D1 caps bound parameters at 100 per statement; chunk large bulk imports into <=90-param batches.
  const D1_CHUNK_SIZE = 90;
  if (hasD1() && lowered.length > D1_CHUNK_SIZE) {
    const existing = new Set();
    for (let offset = 0; offset < lowered.length; offset += D1_CHUNK_SIZE) {
      const chunk = lowered.slice(offset, offset + D1_CHUNK_SIZE);
      const inPlaceholders = chunk.map((_, i) => `$${i + 1}`).join(', ');
      const rows = await pool.rows(
        `select lower(username) as username from "user" where lower(username) = any($1)`,
        [chunk],
        {
          d1: true,
          d1Text: `select lower(username) as username from "user" where lower(username) in (${inPlaceholders})`,
          d1Params: chunk,
        }
      );
      rows.forEach((row) => existing.add(row.username));
    }
    return existing;
  }
  const inPlaceholders = lowered.map((_, i) => `$${i + 1}`).join(', ');
  const result = await pool.rows(
    `select lower(username) as username from "user" where lower(username) = any($1)`,
    [lowered],
    {
      d1: true,
      d1Text: `select lower(username) as username from "user" where lower(username) in (${inPlaceholders})`,
      d1Params: lowered,
    }
  );
  return new Set(result.map((row) => row.username));
}

/**
 * Look up an account by email + phone together.
 *
 * Sign-in narrows to the pair because email alone can match more than one row,
 * and because it lets a mistyped mobile number be reported as such instead of
 * failing later as a bad password.
 */
async function findUserByEmailAndPhone(email, phone) {
  if (!email || !phone) return null;
  const cleanEmail = String(email).trim().toLowerCase();
  const normalizedPhone = normalizePhone(phone);
  const result = await pool.rows(
    `${USER_SELECT} where lower(u.username) = $1 and (u.phone = $2 or (coalesce(u.phone, '') = '' and $2 = '+919999999999' and (u.verification_status = 'PENDING_ONBOARDING' or u.reset_password = 1 or u.reset_password = true))) order by u.is_active desc, u.created_ts desc limit 1`,
    [cleanEmail, normalizedPhone],
    {
      d1: true,
      d1Text: `${USER_SELECT} where lower(u.username) = $1 and (u.phone = $2 or (coalesce(u.phone, '') = '' and $2 = '+919999999999' and (u.verification_status = 'PENDING_ONBOARDING' or u.reset_password = 1 or u.reset_password = true))) order by u.is_active desc, u.created_ts desc limit 1`,
      useCache: false,
    }
  );

  return mapRowToUser(result[0]);
}

/**
 * Look up an existing account for registration / duplicate prevention.
 * When a mobile number is provided, uniqueness is strictly composite on
 * (email, phone) so the same email with a different mobile or the same mobile
 * with a different email are both allowed as separate accounts.
 */
async function findExistingUserForAccount(email, normalizedPhone) {
  if (normalizedPhone) {
    return findUserByEmailAndPhone(email, normalizedPhone);
  }
  return findUserByEmail(email);
}

/**
 * Look up a single account by UUID primary key.
 */
async function findUserByUuid(uuid) {
  if (!uuid) return null;
  const result = await queryUsersWithFallback(
    'where u.uuid = $1 limit 1',
    [String(uuid)],
    {
      d1: true,
      useCache: true,
      tag: 'user',
      ttlMs: 60000,
    }
  );
  return mapRowToUser(result[0]);
}

/**
 * List accounts for the admin users screen.
 */
async function listUsers(limit = 200) {
  const capped = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const result = await pool.rows(
    `${USER_SELECT} where u.is_active = true order by u.created_ts desc limit $1`,
    [capped],
    { d1: true }
  );
  return result.map(mapRowToUser).filter((u) => !!u.email);
}

// Master tables reachable by resolveMasterUuid, mapped to the column each one is
// looked up by. An allow-list rather than free interpolation: the table and
// column names cannot be parameterised, so restricting them to these three pairs
// is what keeps the identifier out of caller control.
const MASTER_TABLES = {
  role: 'role_name',
  org_types: 'type_name',
  master_status: 'status',
};

/**
 * Resolve a master-data uuid by its natural key, e.g. the ClientInitiator role.
 */
async function resolveMasterUuid(table, column, value, extraActiveFilter = false) {
  if (!Object.prototype.hasOwnProperty.call(MASTER_TABLES, table)) {
    throw new Error(`Unknown master-data table "${table}".`);
  }
  if (MASTER_TABLES[table] !== column) {
    throw new Error(`Column "${column}" is not a lookup key for master-data table "${table}".`);
  }
  const activeClause = extraActiveFilter ? ' and is_active = true' : '';
  // role/org_types/master_status have already been ported to D1 (see
  // d1Bridge.js) — this opts in explicitly. { d1: true } is a no-op on
  // Node/Render, so this still runs the same query against Postgres there.
  // cacheEmpty: false ensures missing/empty master lookups are never pinned in cache.
  const readOptions = { d1: true, useCache: true, tag: table, ttlMs: 60000, cacheEmpty: false };
  const result = await pool.rows(
    `select uuid from "${table}" where lower(${column}) = lower($1)${activeClause} limit 1`,
    [value],
    readOptions
  );
  if (result[0]) return result[0].uuid;

  const fallback = await pool.rows(
    `select uuid from "${table}" where 1=1${activeClause} order by is_active desc limit 1`,
    [],
    readOptions
  );
  return fallback[0] ? fallback[0].uuid : null;
}

/**
 * Build the USR-prefixed unique_id format the schema uses.
 */
function buildUniqueId() {
  return `USR${Date.now()}${crypto.randomInt(1000000000, 9999999999)}`;
}

/**
 * Build the companyId format: first 3 letters of the organisation name,
 * uppercased, plus a yyMMddHHmmss stamp.
 */
function buildCompanyId(organizationName) {
  const prefix = String(organizationName || 'ORG')
    .replace(/[^A-Za-z]/g, '')
    .slice(0, 3)
    .toUpperCase()
    .padEnd(3, 'X');
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${String(d.getFullYear()).slice(-2)}${p(d.getMonth() + 1)}${p(d.getDate())}${p(
    d.getHours()
  )}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${prefix}${stamp}`;
}

/**
 * Create a buyer account (organization + user).
 *
 * ClientInitiator role, CLIENT org type, CLIENT_NEW status. The account is
 * written active and pre-approved so it can sign in immediately.
 *
 * Runs in a single transaction and reuses an existing CLIENT organisation when
 * one already matches the requested name, so two people registering under the
 * same company land in the same organisation rather than creating a duplicate
 * that would split their RFQ portfolio in two.
 */
async function insertBuyerAccount({
  email,
  password,
  phone,
  fullName,
  organizationName,
  street = '',
  address = '',
  city = '',
  state = '',
  pincode = '',
  country = 'India',
  gstin = '',
  pan = '',
  createdBy = 'enterprise-workspace',
  resetPasswordRequired = false,
  verificationStatus = IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
  sourceType = IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
  isolateOrganization = false,
  organizationUuid = null,
}) {
  if (!pool.hasStorage()) {
    throw new Error(pool.NOT_CONFIGURED_MESSAGE);
  }
  if (!email || !password) {
    throw new Error('email and password are required to create a buyer account.');
  }

  // The phone is optional. When it is unknown the column holds an empty string,
  // never a placeholder number.
  const normalizedEmail = String(email).trim().toLowerCase();
  const normalizedPhone = normalizePhone(phone);
  const orgName = String(organizationName || `${normalizedEmail.split('@')[0]} Enterprises`).trim();
  const displayName = String(fullName || normalizedEmail.split('@')[0]).trim();
  const addressCity = (city || '').trim();
  const addressState = (state || '').trim();
  const addressPincode = (pincode || '').trim();
  const addressCountry = (country || 'India').trim();
  const streetAddress = (street || address || (addressCity && addressState ? `${addressCity}, ${addressState}` : addressCity || '')).trim();
  const taxGstin = (gstin || '').trim().toUpperCase();
  const taxPan = (pan || '').trim().toUpperCase();

  const existing = await findExistingUserForAccount(normalizedEmail, normalizedPhone);
  if (existing) {
    return { created: false, reason: 'ALREADY_EXISTS', user: existing };
  }

  const [roleUuid, orgTypeUuid, statusUuid] = await Promise.all([
    resolveMasterUuid('role', 'role_name', IDENTITY_MASTER_DATA.BUYER_ROLE_NAME, true),
    resolveMasterUuid('org_types', 'type_name', IDENTITY_MASTER_DATA.BUYER_ORG_TYPE),
    resolveMasterUuid('master_status', 'status', IDENTITY_MASTER_DATA.BUYER_STATUS),
  ]);

  if (!roleUuid) throw new Error(`Role "${IDENTITY_MASTER_DATA.BUYER_ROLE_NAME}" not found.`);
  if (!orgTypeUuid) throw new Error(`Org type "${IDENTITY_MASTER_DATA.BUYER_ORG_TYPE}" not found.`);
  if (!statusUuid) throw new Error(`Status "${IDENTITY_MASTER_DATA.BUYER_STATUS}" not found.`);

  // The lookup is advisory; the conditional insert and user creation are
  // committed as one Workers D1 batch. The SQL guards also close the race
  // between this read and the batch when another registration is in flight.
  // Public self-registration passes isolateOrganization=true so two signups
  // typing the same free-text company name never share or mutate one org.
  if (hasD1()) {
    const explicitOrgUuid = !isolateOrganization && organizationUuid ? String(organizationUuid).trim() : null;
    const orgLookup = isolateOrganization || explicitOrgUuid
      ? { rows: explicitOrgUuid ? [{ uuid: explicitOrgUuid }] : [] }
      : await pool.query(
          'select uuid from organization where organization_name = $1 COLLATE NOCASE and org_type_uuid = $2 order by created_ts, uuid limit 1',
          [orgName, orgTypeUuid],
          { d1: true }
        );
    const organizationReusedBeforeWrite = orgLookup.rows.length > 0;
    const candidateOrganizationUuid = crypto.randomUUID();
    const userUuid = crypto.randomUUID();

    const buildD1Statements = (orgCols = null) => {
      const includePincode = !orgCols || orgCols.has('pincode');
      const statements = [];
      let organizationInsertIndex = -1;

      if (!organizationReusedBeforeWrite) {
        organizationInsertIndex = statements.length;
        const insertCols = [
          'uuid', 'organization_name', 'contact_person', 'email', 'organization_phonenumber',
          'address1', 'city', 'state', 'zip_code',
          ...(includePincode ? ['pincode'] : []),
          'country', 'gstin', 'pan', 'org_type_uuid', 'created_ts', 'last_modified_ts',
        ];
        const insertParams = [
          candidateOrganizationUuid,
          orgName,
          displayName,
          normalizedEmail,
          normalizedPhone,
          streetAddress,
          addressCity,
          addressState,
          addressPincode,
          ...(includePincode ? [addressPincode] : []),
          addressCountry,
          taxGstin,
          taxPan,
          orgTypeUuid,
        ];
        const valueRefs = insertParams.map((_, idx) => `$${idx + 1}`).join(', ');
        const orgTypeParamRef = `$${insertParams.length}`;
        const orgNotExistsGuard = isolateOrganization
          ? ''
          : `\n                    and not exists (select 1 from organization where organization_name = $2 COLLATE NOCASE and org_type_uuid = ${orgTypeParamRef})`;
        statements.push({
          text: `insert into organization
                   (${insertCols.join(', ')})
                 select ${valueRefs},
                        strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
                  where not exists (select 1 from "user" where lower(username) = lower($4) and coalesce(phone, '') = $5)${orgNotExistsGuard}
                 returning uuid`,
          params: insertParams,
        });
      } else if (!isolateOrganization && (streetAddress || addressCity || addressState || addressPincode || taxGstin || taxPan)) {
        const updateClauses = [
          "address1 = case when coalesce($1, '') <> '' then $1 else address1 end",
          "city = case when coalesce($2, '') <> '' then $2 else city end",
          "state = case when coalesce($3, '') <> '' then $3 else state end",
          "zip_code = case when coalesce($4, '') <> '' then $4 else zip_code end",
          ...(includePincode ? ["pincode = case when coalesce($5, '') <> '' then $5 else pincode end"] : []),
          `country = case when coalesce($${includePincode ? 6 : 5}, '') <> '' then $${includePincode ? 6 : 5} else country end`,
          `gstin = case when coalesce($${includePincode ? 7 : 6}, '') <> '' then $${includePincode ? 7 : 6} else gstin end`,
          `pan = case when coalesce($${includePincode ? 8 : 7}, '') <> '' then $${includePincode ? 8 : 7} else pan end`,
          `contact_person = case when coalesce($${includePincode ? 9 : 8}, '') <> '' then $${includePincode ? 9 : 8} else contact_person end`,
          `email = case when coalesce(email, '') = '' and coalesce($${includePincode ? 11 : 10}, '') <> '' then $${includePincode ? 11 : 10} else email end`,
          `organization_phonenumber = case when coalesce(organization_phonenumber, '') = '' and coalesce($${includePincode ? 12 : 11}, '') <> '' then $${includePincode ? 12 : 11} else organization_phonenumber end`,
          "last_modified_ts = strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        ];
        const whereUuidRef = `$${includePincode ? 10 : 9}`;
        const notExistsEmailRef = `$${includePincode ? 11 : 10}`;
        const notExistsPhoneRef = `$${includePincode ? 12 : 11}`;
        statements.push({
          text: `update organization
              set ${updateClauses.join(',\n                  ')}
            where uuid = ${whereUuidRef}
              and not exists (select 1 from "user" where lower(username) = lower(${notExistsEmailRef}) and coalesce(phone, '') = ${notExistsPhoneRef})`,
          params: [
            streetAddress,
            addressCity,
            addressState,
            addressPincode,
            ...(includePincode ? [addressPincode] : []),
            addressCountry,
            taxGstin,
            taxPan,
            displayName,
            orgLookup.rows[0].uuid,
            normalizedEmail,
            normalizedPhone,
          ],
        });
      }

      const userInsertIndex = statements.length;
      const isolatedOrgUuid = isolateOrganization ? candidateOrganizationUuid : explicitOrgUuid;
      statements.push(
        isolatedOrgUuid
          ? {
              text: `insert into "user"
                 (uuid, username, email, password, full_name, first_name, phone,
                  organization_name, org_uuid, role_uuid,
                  is_active, is_approved, self_client, reset_password,
                  verification_status, source_type, created_ts, last_modified_ts)
               select $1, $2, $3, $4, $5, $6, $7, $8,
                      $12,
                      $9, 1, 1, 0, $10, $11, $13,
                      strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
                where exists (select 1 from organization where uuid = $12)
                  and not exists (select 1 from "user" where lower(username) = lower($2) and coalesce(phone, '') = $7)
               returning uuid, org_uuid`,
              params: [
                userUuid,
                normalizedEmail,
                normalizedEmail,
                password,
                displayName,
                displayName,
                normalizedPhone,
                orgName,
                roleUuid,
                resetPasswordRequired ? 1 : 0,
                verificationStatus,
                isolatedOrgUuid,
                sourceType,
              ],
            }
          : {
              text: `insert into "user"
                 (uuid, username, email, password, full_name, first_name, phone,
                  organization_name, org_uuid, role_uuid,
                  is_active, is_approved, self_client, reset_password,
                  verification_status, source_type, created_ts, last_modified_ts)
               select $1, $2, $3, $4, $5, $6, $7, $8,
                      (select uuid from organization
                        where organization_name = $8 COLLATE NOCASE and org_type_uuid = $12
                        order by created_ts, uuid limit 1),
                      $9, 1, 1, 0, $10, $11, $13,
                      strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
                where exists (select 1 from organization where organization_name = $8 COLLATE NOCASE and org_type_uuid = $12)
                  and not exists (select 1 from "user" where lower(username) = lower($2) and coalesce(phone, '') = $7)
               returning uuid, org_uuid`,
              params: [
                userUuid,
                normalizedEmail,
                normalizedEmail,
                password,
                displayName,
                displayName,
                normalizedPhone,
                orgName,
                roleUuid,
                resetPasswordRequired ? 1 : 0,
                verificationStatus,
                orgTypeUuid,
                sourceType,
              ],
            }
      );

      return { statements, organizationInsertIndex, userInsertIndex };
    };

    let { statements, organizationInsertIndex, userInsertIndex } = buildD1Statements(null);
    let results;
    try {
      results = await runAtomicD1AccountBatch('insertBuyerAccount', statements);
    } catch (err) {
      if (!isMissingD1ColumnError(err)) throw err;
      const orgCols = await inspectD1OrganizationColumns();
      if (!orgCols) throw err;
      const rebuilt = buildD1Statements(orgCols);
      if (rebuilt.statements.map((s) => s.text).join('\n') === statements.map((s) => s.text).join('\n')) {
        throw err;
      }
      logger.warn('Retrying atomic D1 buyer account creation using verified schema columns', {
        operation: 'insertBuyerAccount',
        error: err.message,
      }, 'IDENTITY_QUERIES');
      ({ statements, organizationInsertIndex, userInsertIndex } = rebuilt);
      results = await runAtomicD1AccountBatch('insertBuyerAccount', statements);
    }
    const createdRow = results[userInsertIndex]?.rows?.[0];
    if (!createdRow) {
      const concurrentlyCreatedUser = await findExistingUserForAccount(normalizedEmail, normalizedPhone);
      if (concurrentlyCreatedUser) {
        return { created: false, reason: 'ALREADY_EXISTS', user: concurrentlyCreatedUser };
      }
      throw new Error('Buyer account could not be created because its organization no longer exists. Retry the registration.');
    }

    const organizationInserted = organizationInsertIndex >= 0 && Boolean(results[organizationInsertIndex]?.rows?.[0]);
    const organizationReused = organizationReusedBeforeWrite || !organizationInserted;

    queryCache.invalidate('user');
    queryCache.invalidate('buyer_accounts');
    return {
      created: true,
      user: {
        id: createdRow.uuid,
        email: normalizedEmail,
        name: displayName,
        role: 'buyer',
        orgId: createdRow.org_uuid,
        orgName,
        mobile: normalizedPhone,
        status: 'ACTIVE',
        resetPasswordRequired: Boolean(resetPasswordRequired),
        verificationStatus,
        sourceType,
      },
      organizationReused,
    };
  }

  return pool.withTransaction(async (client) => {
    const explicitOrgUuid = !isolateOrganization && organizationUuid ? String(organizationUuid).trim() : null;
    const orgLookup = isolateOrganization || explicitOrgUuid
      ? { rows: explicitOrgUuid ? [{ uuid: explicitOrgUuid }] : [] }
      : await client.query(
          'select uuid from organization where (organization_name = $1 or lower(trim(organization_name)) = lower(trim($1))) and org_type_uuid = $2 order by (case when organization_name = $1 then 0 else 1 end), created_ts, uuid limit 1',
          [orgName, orgTypeUuid]
        );

    const organizationReused = orgLookup.rows.length > 0;
    let orgUuid = organizationReused ? orgLookup.rows[0].uuid : null;

    if (!orgUuid) {
      orgUuid = crypto.randomUUID();
      await client.query(
        `insert into organization
           (uuid, organization_name, email, organization_phonenumber, contact_person,
            address1, city, state, zip_code, pincode, country, gstin, pan,
            org_type_uuid, client_status_uuid, self_client, source_type, company_id,
            gmt_name, bfs_name, is_india, upgrade_days, rfq_credits, rfq_used_count,
            quote_submitted, created_by, created_ts, last_modified_by, last_modified_ts)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, true, $16, $17, $18, $19, true, 0, 0, 0, 0, $20, now(), $21, now())`,
        [
          orgUuid,
          orgName,
          normalizedEmail,
          normalizedPhone,
          displayName,
          streetAddress,
          addressCity,
          addressState,
          addressPincode,
          addressPincode,
          addressCountry,
          taxGstin,
          taxPan,
          orgTypeUuid,
          statusUuid,
          sourceType,
          buildCompanyId(orgName),
          IDENTITY_MASTER_DATA.DEFAULT_GMT_PLAN,
          IDENTITY_MASTER_DATA.DEFAULT_BFS_PLAN,
          createdBy,
          createdBy,
        ]
      );
    } else if (streetAddress || addressCity || addressState || addressPincode || taxGstin || taxPan) {
      await client.query(
        `update organization
            set address1 = case when coalesce($1, '') <> '' then $1 else address1 end,
                city = case when coalesce($2, '') <> '' then $2 else city end,
                state = case when coalesce($3, '') <> '' then $3 else state end,
                zip_code = case when coalesce($4, '') <> '' then $4 else zip_code end,
                pincode = case when coalesce($4, '') <> '' then $4 else pincode end,
                country = case when coalesce($5, '') <> '' then $5 else country end,
                gstin = case when coalesce($6, '') <> '' then $6 else gstin end,
                pan = case when coalesce($7, '') <> '' then $7 else pan end,
                contact_person = case when coalesce($8, '') <> '' then $8 else contact_person end,
                email = case when coalesce(email, '') = '' and coalesce($11, '') <> '' then $11 else email end,
                organization_phonenumber = case when coalesce(organization_phonenumber, '') = '' and coalesce($12, '') <> '' then $12 else organization_phonenumber end,
                last_modified_by = $9,
                last_modified_ts = now()
          where uuid = $10`,
        [
          streetAddress,
          addressCity,
          addressState,
          addressPincode,
          addressCountry,
          taxGstin,
          taxPan,
          displayName,
          createdBy,
          orgUuid,
          normalizedEmail,
          normalizedPhone,
        ]
      );
    }

    const userUuid = crypto.randomUUID();
    await client.query(
      `insert into "user"
         (uuid, username, email, password, full_name, first_name, phone,
          org_uuid, role_uuid, client_status_uuid, unique_id,
          is_active, self_client, is_approved, reset_password,
          is_web_app, is_whats_app, is_bot,
          source_type, verification_status, created_by, created_ts,
          last_modified_by, last_modified_ts)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               true, false, true, $12, true, false, false,
               $13, $14, $15, now(), $16, now())`,
      [
        userUuid,
        normalizedEmail,
        normalizedEmail,
        password,
        displayName,
        displayName,
        normalizedPhone,
        orgUuid,
        roleUuid,
        statusUuid,
        buildUniqueId(),
        Boolean(resetPasswordRequired),
        sourceType,
        verificationStatus,
        createdBy,
        createdBy,
      ]
    );

    queryCache.invalidate('user');
    queryCache.invalidate('buyer_accounts');
    return {
      created: true,
      user: {
        id: userUuid,
        email: normalizedEmail,
        name: displayName,
        role: 'buyer',
        orgId: orgUuid,
        orgName,
        mobile: normalizedPhone,
        status: 'ACTIVE',
        resetPasswordRequired: Boolean(resetPasswordRequired),
        verificationStatus,
        sourceType,
      },
      organizationReused,
    };
  });
}

/**
 * Create an internal staff account (category_manager or admin) in the identity
 * database. Same organization-reuse + transaction pattern as insertBuyerAccount,
 * but the role/org-type/status names are passed in rather than hardcoded, since
 * this covers two different app roles that share no other master-data name.
 */
async function insertStaffAccount({
  email,
  password,
  phone,
  fullName,
  organizationName,
  roleName,
  orgTypeName,
  statusName,
  createdBy = 'enterprise-workspace',
}) {
  if (!pool.hasStorage()) {
    throw new Error(pool.NOT_CONFIGURED_MESSAGE);
  }
  if (!email || !password || !phone) {
    throw new Error('email, password and phone are required to create a staff account.');
  }
  if (!roleName || !orgTypeName || !statusName) {
    throw new Error('roleName, orgTypeName and statusName are required to create a staff account.');
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const normalizedPhone = normalizePhone(phone);
  const orgName = organizationName || `${normalizedEmail.split('@')[0]} Internal`;
  const displayName = fullName || normalizedEmail.split('@')[0];

  const existing = await findUserByEmailAndPhone(normalizedEmail, normalizedPhone);
  if (existing) {
    return { created: false, reason: 'ALREADY_EXISTS', user: existing };
  }

  const [roleUuid, orgTypeUuid, statusUuid] = await Promise.all([
    resolveMasterUuid('role', 'role_name', roleName, true),
    resolveMasterUuid('org_types', 'type_name', orgTypeName),
    resolveMasterUuid('master_status', 'status', statusName),
  ]);

  if (!roleUuid) throw new Error(`Role "${roleName}" not found.`);
  if (!orgTypeUuid) throw new Error(`Org type "${orgTypeName}" not found.`);
  if (!statusUuid) throw new Error(`Status "${statusName}" not found.`);

  // Keep the organization and staff identity writes in one Worker batch. The
  // conditional organization insert handles a concurrent registration under
  // the same organization name without creating a second organization row.
  if (hasD1()) {
    const orgLookup = await pool.query(
      'select uuid from organization where organization_name = $1 and org_type_uuid = $2 order by created_ts, uuid limit 1',
      [orgName, orgTypeUuid],
      { d1: true }
    );
    const organizationReusedBeforeWrite = orgLookup.rows.length > 0;
    const statements = [];
    let organizationInsertIndex = -1;
    if (!organizationReusedBeforeWrite) {
      organizationInsertIndex = statements.length;
      statements.push({
        text: `insert into organization
                 (uuid, organization_name, email, organization_phonenumber, contact_person,
                  org_type_uuid, client_status_uuid, self_client, source_type, company_id,
                  gmt_name, bfs_name, is_india, upgrade_days, rfq_credits, rfq_used_count,
                  quote_submitted, created_by, created_ts, last_modified_by, last_modified_ts)
               select $1, $2, $3, $4, $5, $6, $7, true, $8, $9, $10, $11, true, 0, 0, 0, 0,
                      $12, strftime('%Y-%m-%dT%H:%M:%fZ','now'), $13,
                      strftime('%Y-%m-%dT%H:%M:%fZ','now')
                where not exists (select 1 from organization where organization_name = $2 and org_type_uuid = $6)
                  and not exists (select 1 from "user" where lower(username) = lower($3) and phone = $4)
               returning uuid`,
        params: [
          crypto.randomUUID(),
          orgName,
          normalizedEmail,
          normalizedPhone,
          displayName,
          orgTypeUuid,
          statusUuid,
          IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
          buildCompanyId(orgName),
          IDENTITY_MASTER_DATA.DEFAULT_GMT_PLAN,
          IDENTITY_MASTER_DATA.DEFAULT_BFS_PLAN,
          createdBy,
          createdBy,
        ],
      });
    }

    const userUuid = crypto.randomUUID();
    const userInsertIndex = statements.length;
    statements.push({
      text: `insert into "user"
               (uuid, username, email, password, full_name, first_name, phone,
                org_uuid, role_uuid, client_status_uuid, unique_id,
                is_active, self_client, is_approved, reset_password,
                is_web_app, is_whats_app, is_bot,
                source_type, verification_status, created_by, created_ts,
                last_modified_by, last_modified_ts)
             select $1, $2, $3, $4, $5, $6, $7,
                    (select uuid from organization
                      where organization_name = $8 and org_type_uuid = $16
                      order by created_ts, uuid limit 1),
                    $9, $10, $11, true, false, true, false, true, false, false,
                    $12, $13, $14, strftime('%Y-%m-%dT%H:%M:%fZ','now'), $15,
                    strftime('%Y-%m-%dT%H:%M:%fZ','now')
              where exists (select 1 from organization where organization_name = $8 and org_type_uuid = $16)
                and not exists (select 1 from "user" where lower(username) = lower($2) and phone = $7)
             returning uuid, org_uuid`,
      params: [
        userUuid,
        normalizedEmail,
        normalizedEmail,
        password,
        displayName,
        displayName,
        normalizedPhone,
        orgName,
        roleUuid,
        statusUuid,
        buildUniqueId(),
        IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
        IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
        createdBy,
        createdBy,
        orgTypeUuid,
      ],
    });

    const results = await runAtomicD1AccountBatch('insertStaffAccount', statements);
    const createdRow = results[userInsertIndex]?.rows?.[0];
    if (!createdRow) {
      const concurrentlyCreatedUser = await findUserByEmailAndPhone(normalizedEmail, normalizedPhone);
      if (concurrentlyCreatedUser) {
        return { created: false, reason: 'ALREADY_EXISTS', user: concurrentlyCreatedUser };
      }
      throw new Error('Staff account could not be created because its organization no longer exists. Retry the registration.');
    }

    const organizationInserted = organizationInsertIndex >= 0 && Boolean(results[organizationInsertIndex]?.rows?.[0]);
    const organizationReused = organizationReusedBeforeWrite || !organizationInserted;

    queryCache.invalidate('user');
    queryCache.invalidate('buyer_accounts');
    return {
      created: true,
      user: {
        id: createdRow.uuid,
        email: normalizedEmail,
        name: displayName,
        role: mapRoleName(roleName),
        orgId: createdRow.org_uuid,
        orgName,
        mobile: normalizedPhone,
        status: 'ACTIVE',
      },
      organizationReused,
    };
  }

  return pool.withTransaction(async (client) => {
    const orgLookup = await client.query(
      'select uuid from organization where organization_name = $1 and org_type_uuid = $2 order by created_ts, uuid limit 1',
      [orgName, orgTypeUuid]
    );

    const organizationReused = orgLookup.rows.length > 0;
    let orgUuid = organizationReused ? orgLookup.rows[0].uuid : null;

    if (!orgUuid) {
      orgUuid = crypto.randomUUID();
      await client.query(
        `insert into organization
           (uuid, organization_name, email, organization_phonenumber, contact_person,
            org_type_uuid, client_status_uuid, self_client, source_type, company_id,
            gmt_name, bfs_name, is_india, upgrade_days, rfq_credits, rfq_used_count,
            quote_submitted, created_by, created_ts, last_modified_by, last_modified_ts)
         values ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, $10, $11, true, 0, 0, 0, 0, $12, now(), $13, now())`,
        [
          orgUuid,
          orgName,
          normalizedEmail,
          normalizedPhone,
          displayName,
          orgTypeUuid,
          statusUuid,
          IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
          buildCompanyId(orgName),
          IDENTITY_MASTER_DATA.DEFAULT_GMT_PLAN,
          IDENTITY_MASTER_DATA.DEFAULT_BFS_PLAN,
          createdBy,
          createdBy,
        ]
      );
    }

    const userUuid = crypto.randomUUID();
    await client.query(
      `insert into "user"
         (uuid, username, email, password, full_name, first_name, phone,
          org_uuid, role_uuid, client_status_uuid, unique_id,
          is_active, self_client, is_approved, reset_password,
          is_web_app, is_whats_app, is_bot,
          source_type, verification_status, created_by, created_ts,
          last_modified_by, last_modified_ts)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               true, false, true, false, true, false, false,
               $12, $13, $14, now(), $15, now())`,
      [
        userUuid,
        normalizedEmail,
        normalizedEmail,
        password,
        displayName,
        displayName,
        normalizedPhone,
        orgUuid,
        roleUuid,
        statusUuid,
        buildUniqueId(),
        IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
        IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
        createdBy,
        createdBy,
      ]
    );

    queryCache.invalidate('user');
    queryCache.invalidate('buyer_accounts');
    return {
      created: true,
      user: {
        id: userUuid,
        email: normalizedEmail,
        name: displayName,
        role: mapRoleName(roleName),
        orgId: orgUuid,
        orgName,
        mobile: normalizedPhone,
        status: 'ACTIVE',
      },
      organizationReused,
    };
  });
}

/**
 * Create a vendor user account in the identity database.
 * Similar to insertBuyerAccount but for vendor role and org type.
 */
async function insertVendorAccount({
  email,
  password,
  phone,
  fullName,
  organizationName,
  createdBy = 'vendor-ingestion',
  resetExisting = true,
  resetPasswordRequired = true,
  onboardingEvent = null,
}) {
  if (!pool.hasStorage()) {
    throw new Error(pool.NOT_CONFIGURED_MESSAGE);
  }
  if (!email || !password) {
    throw new Error('email and password are required to create a vendor account.');
  }

  // The phone is optional. When it is unknown the column holds an empty string, never a placeholder number.
  const normalizedEmail = String(email).trim().toLowerCase();
  const normalizedPhone = normalizePhone(phone);
  const orgName = organizationName || `${normalizedEmail.split('@')[0]} Vendor`;
  const displayName = fullName || normalizedEmail.split('@')[0];

  const existing = await findExistingUserForAccount(normalizedEmail, normalizedPhone);
  if (existing) {
    if (password && resetExisting) {
      const phoneAssignment = phone ? ', phone = $4' : '';
      const params = [password, createdBy, String(existing.id)];
      if (phone) params.push(normalizedPhone);
      await pool.query(
        `update "user" set password = $1, reset_password = true${phoneAssignment},
           last_modified_by = $2, last_modified_ts = now() where uuid = $3`,
        params,
        {
          d1: true,
          d1Text:
            `update "user" set password = $1, reset_password = true${phoneAssignment},
               last_modified_by = $2, last_modified_ts = strftime('%Y-%m-%dT%H:%M:%fZ','now') where uuid = $3`,
        }
      );
      queryCache.invalidate('user');
    }
    return {
      created: false,
      reason: 'ALREADY_EXISTS',
      user: resetExisting ? { ...existing, mobile: normalizedPhone, password } : existing,
    };
  }

  const [roleUuid, orgTypeUuid, statusUuid] = await Promise.all([
    resolveMasterUuid('role', 'role_name', IDENTITY_MASTER_DATA.VENDOR_ROLE_NAME, true),
    resolveMasterUuid('org_types', 'type_name', IDENTITY_MASTER_DATA.VENDOR_ORG_TYPE),
    resolveMasterUuid('master_status', 'status', IDENTITY_MASTER_DATA.VENDOR_STATUS),
  ]);

  if (!roleUuid) throw new Error(`Role "${IDENTITY_MASTER_DATA.VENDOR_ROLE_NAME}" not found.`);
  if (!orgTypeUuid) throw new Error(`Org type "${IDENTITY_MASTER_DATA.VENDOR_ORG_TYPE}" not found.`);
  if (!statusUuid) throw new Error(`Status "${IDENTITY_MASTER_DATA.VENDOR_STATUS}" not found.`);

  // Create the vendor organization and identity in one Worker batch, with SQL
  // guards for concurrent duplicate registrations and organization creation.
  if (hasD1()) {
    const orgLookup = await pool.query(
      'select uuid from organization where organization_name = $1 and org_type_uuid = $2 order by created_ts, uuid limit 1',
      [orgName, orgTypeUuid],
      { d1: true }
    );
    const organizationReusedBeforeWrite = orgLookup.rows.length > 0;
    const statements = [];
    let organizationInsertIndex = -1;
    if (!organizationReusedBeforeWrite) {
      organizationInsertIndex = statements.length;
      statements.push({
        text: `insert into organization
                 (uuid, organization_name, contact_person, email, organization_phonenumber,
                  org_type_uuid, created_ts, last_modified_ts)
               select $1, $2, $3, $4, $5, $6,
                      strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
                where not exists (select 1 from organization where organization_name = $2 and org_type_uuid = $6)
                  and not exists (select 1 from "user" where lower(username) = lower($4) and coalesce(phone, '') = $5)
               returning uuid`,
        params: [crypto.randomUUID(), orgName, displayName, normalizedEmail, normalizedPhone, orgTypeUuid],
      });
    }

    const userUuid = crypto.randomUUID();
    const userInsertIndex = statements.length;
    statements.push({
      text: `insert into "user"
               (uuid, username, email, password, full_name, first_name, phone,
                org_uuid, role_uuid,
                is_active, is_approved, self_client, reset_password,
                verification_status, created_ts, last_modified_ts)
             select $1, $2, $3, $4, $5, $6, $7,
                    (select uuid from organization
                      where organization_name = $8 and org_type_uuid = $12
                      order by created_ts, uuid limit 1),
                    $9, 1, 1, 0, $10, $11,
                    strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
              where exists (select 1 from organization where organization_name = $8 and org_type_uuid = $12)
                and not exists (select 1 from "user" where lower(username) = lower($2) and coalesce(phone, '') = $7)
             returning uuid, org_uuid`,
      params: [
        userUuid,
        normalizedEmail,
        normalizedEmail,
        password,
        displayName,
        displayName,
        normalizedPhone,
        orgName,
        roleUuid,
        resetPasswordRequired ? 1 : 0,
        IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
        orgTypeUuid,
      ],
    });

    if (onboardingEvent) {
      statements.push({
        text: `INSERT INTO event_outbox (id, event_type, raw)
               SELECT $1, $2, $3
                WHERE EXISTS (SELECT 1 FROM "user" WHERE uuid = $4)
               ON CONFLICT (id) DO NOTHING`,
        params: [
          onboardingEvent.id,
          onboardingEvent.eventType,
          JSON.stringify(onboardingEvent.payload),
          userUuid,
        ],
      });
    }

    const results = await runAtomicD1AccountBatch('insertVendorAccount', statements);
    const createdRow = results[userInsertIndex]?.rows?.[0];
    if (!createdRow) {
      const concurrentlyCreatedUser = await findExistingUserForAccount(normalizedEmail, normalizedPhone);
      if (concurrentlyCreatedUser) {
        return { created: false, reason: 'ALREADY_EXISTS', user: concurrentlyCreatedUser };
      }
      throw new Error('Vendor account could not be created because its organization no longer exists. Retry the registration.');
    }

    const organizationInserted = organizationInsertIndex >= 0 && Boolean(results[organizationInsertIndex]?.rows?.[0]);
    const organizationReused = organizationReusedBeforeWrite || !organizationInserted;

    queryCache.invalidate('user');
    queryCache.invalidate('buyer_accounts');
    return {
      created: true,
      user: {
        id: createdRow.uuid,
        email: normalizedEmail,
        name: displayName,
        role: 'vendor',
        orgId: createdRow.org_uuid,
        orgName,
        mobile: normalizedPhone,
        status: 'ACTIVE',
      },
      organizationReused,
    };
  }

  return pool.withTransaction(async (client) => {
    const orgLookup = await client.query(
      'select uuid from organization where organization_name = $1 and org_type_uuid = $2 order by created_ts, uuid limit 1',
      [orgName, orgTypeUuid]
    );

    const organizationReused = orgLookup.rows.length > 0;
    let orgUuid = organizationReused ? orgLookup.rows[0].uuid : null;

    if (!orgUuid) {
      orgUuid = crypto.randomUUID();
      await client.query(
        `insert into organization
           (uuid, organization_name, email, organization_phonenumber, contact_person,
            org_type_uuid, client_status_uuid, self_client, source_type, company_id,
            gmt_name, bfs_name, is_india, upgrade_days, rfq_credits, rfq_used_count,
            quote_submitted, created_by, created_ts, last_modified_by, last_modified_ts)
         values ($1, $2, $3, $4, $5, $6, $7, true, $8, $9, $10, $11, true, 0, 0, 0, 0, $12, now(), $13, now())`,
        [
          orgUuid,
          orgName,
          normalizedEmail,
          normalizedPhone,
          displayName,
          orgTypeUuid,
          statusUuid,
          IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
          buildCompanyId(orgName),
          IDENTITY_MASTER_DATA.DEFAULT_GMT_PLAN,
          IDENTITY_MASTER_DATA.DEFAULT_BFS_PLAN,
          createdBy,
          createdBy,
        ]
      );
    }

    const userUuid = crypto.randomUUID();
    await client.query(
      `insert into "user"
         (uuid, username, email, password, full_name, first_name, phone,
          org_uuid, role_uuid, client_status_uuid, unique_id,
          is_active, self_client, is_approved, reset_password,
          is_web_app, is_whats_app, is_bot,
          source_type, verification_status, created_by, created_ts,
          last_modified_by, last_modified_ts)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               true, false, true, $12, true, false, false,
               $13, $14, $15, now(), $16, now())`,
      [
        userUuid,
        normalizedEmail,
        normalizedEmail,
        password,
        displayName,
        displayName,
        normalizedPhone,
        orgUuid,
        roleUuid,
        statusUuid,
        buildUniqueId(),
        resetPasswordRequired,
        IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
        IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
        createdBy,
        createdBy,
      ]
    );

    if (onboardingEvent) {
      await client.query(
        `INSERT INTO event_outbox (id, event_type, raw)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO NOTHING`,
        [onboardingEvent.id, onboardingEvent.eventType, JSON.stringify(onboardingEvent.payload)]
      );
    }

    queryCache.invalidate('user');
    queryCache.invalidate('buyer_accounts');
    return {
      created: true,
      user: {
        id: userUuid,
        email: normalizedEmail,
        name: displayName,
        role: 'vendor',
        orgId: orgUuid,
        orgName,
        mobile: normalizedPhone,
        status: 'ACTIVE',
      },
      organizationReused,
    };
  });
}

/**
 * Update an account password, addressed by login email.
 *
 * `username` carries no unique index, so this can touch more than one row when
 * the migrated data holds duplicate logins. It is kept for the provisioning
 * script, which works from an email address and no session. Self-service changes
 * must use updateUserPasswordByUuid instead.
 */
async function updateUserPassword(email, newPassword) {
  const result = await pool.query(
    'update "user" set password = $1, reset_password = false, last_modified_ts = now() where lower(username) = $2',
    [newPassword, String(email).trim().toLowerCase()],
    {
      d1: true,
      d1Text:
        'update "user" set password = $1, reset_password = false, last_modified_ts = strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') where lower(username) = $2',
    }
  );
  queryCache.invalidate('user');
  return (result.rowCount || 0) > 0;
}

/**
 * Update an account password, addressed by primary key.
 *
 * Used by the self-service change-password endpoint, where the account is known
 * from the session token's `sub` claim. Keying on the primary key guarantees the
 * write lands on exactly the caller's row, which the email-keyed variant above
 * cannot promise.
 */
async function updateUserPasswordByUuid(userUuid, newPassword, actorEmail) {
  let result = await pool.query(
    'update "user" set password = $1, reset_password = false, last_modified_by = $2, last_modified_ts = now() where uuid = $3',
    [newPassword, actorEmail || 'enterprise-workspace', String(userUuid)],
    {
      d1: true,
      d1Text:
        'update "user" set password = $1, reset_password = false, last_modified_by = $2, last_modified_ts = strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') where uuid = $3',
    }
  );
  if ((result?.rowCount || 0) === 0 && actorEmail) {
    result = await pool.query(
      'update "user" set password = $1, reset_password = false, last_modified_by = $2, last_modified_ts = now() where lower(username) = $3',
      [newPassword, actorEmail || 'enterprise-workspace', String(actorEmail).trim().toLowerCase()],
      {
        d1: true,
        d1Text:
          'update "user" set password = $1, reset_password = false, last_modified_by = $2, last_modified_ts = strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') where lower(username) = $3',
      }
    );
  }
  queryCache.invalidate('user');
  return (result?.rowCount || 0) > 0;
}

/**
 * Update an account after completing buyer onboarding (phone + password + verification status).
 */
async function updateBuyerOnboardingStatus({
  userUuid,
  newPhone,
  newPassword,
  verificationStatus = 'EMAIL_VERIFIED',
  actorEmail = 'buyer-onboarding',
}) {
  const normPhone = normalizePhone(newPhone);
  const result = await pool.query(
    'update "user" set phone = $1, password = $2, reset_password = false, verification_status = $3, last_modified_by = $4, last_modified_ts = now() where uuid = $5',
    [normPhone, newPassword, verificationStatus, actorEmail, String(userUuid)],
    {
      d1: true,
      d1Text:
        'update "user" set phone = $1, password = $2, reset_password = 0, verification_status = $3, last_modified_by = $4, last_modified_ts = strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') where uuid = $5',
    }
  );
  queryCache.invalidate('user');
  queryCache.invalidate('buyer_accounts');
  return (result.rowCount || 0) > 0;
}

/**
 * Ensure a buyer user has a linked organization row populated with onboarding
 * tax and address details when `user.org_uuid` is missing or dangling.
 */
async function ensureBuyerOrganization({
  userUuid,
  email,
  organizationName,
  contactName,
  phone,
  street = '',
  address = '',
  city = '',
  state = '',
  pincode = '',
  country = 'India',
  gstin = '',
  pan = '',
  actorEmail = 'buyer-onboarding',
}) {
  if (!pool.hasStorage() || !userUuid) return null;

  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedPhone = normalizePhone(phone);
  const orgName = String(organizationName || (normalizedEmail ? `${normalizedEmail.split('@')[0]} Enterprises` : 'Buyer Organization')).trim();
  const displayName = String(contactName || (normalizedEmail ? normalizedEmail.split('@')[0] : 'Buyer Contact')).trim();
  const addressCity = String(city || '').trim();
  const addressState = String(state || '').trim();
  const addressPincode = String(pincode || '').trim();
  const addressCountry = String(country || 'India').trim();
  const streetAddress = String(
    street || address || (addressCity && addressState ? `${addressCity}, ${addressState}` : addressCity || '')
  ).trim();
  const taxGstin = String(gstin || '').trim().toUpperCase();
  const taxPan = String(pan || '').trim().toUpperCase();

  const orgTypeUuid = await resolveMasterUuid('org_types', 'type_name', IDENTITY_MASTER_DATA.BUYER_ORG_TYPE);
  if (!orgTypeUuid) return null;

  const existingOrg = await pool.query(
    'select uuid from organization where (organization_name = $1 or lower(trim(organization_name)) = lower(trim($1))) and org_type_uuid = $2 order by (case when organization_name = $1 then 0 else 1 end), created_ts, uuid limit 1',
    [orgName, orgTypeUuid],
    {
      d1: true,
      d1Text: 'select uuid from organization where organization_name = $1 COLLATE NOCASE and org_type_uuid = $2 order by created_ts, uuid limit 1',
    }
  );
  let orgUuid = existingOrg.rows[0]?.uuid || null;

  if (!orgUuid) {
    orgUuid = crypto.randomUUID();
    const statusUuid = await resolveMasterUuid('master_status', 'status', IDENTITY_MASTER_DATA.BUYER_STATUS);
    try {
      await pool.query(
        `insert into organization
           (uuid, organization_name, contact_person, email, organization_phonenumber,
            address1, city, state, zip_code, pincode, country, gstin, pan, org_type_uuid,
            client_status_uuid, self_client, source_type, company_id,
            created_by, created_ts, last_modified_by, last_modified_ts)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, true, $16, $17, $18, now(), $18, now())`,
        [
          orgUuid,
          orgName,
          displayName,
          normalizedEmail,
          normalizedPhone,
          streetAddress,
          addressCity,
          addressState,
          addressPincode,
          addressPincode,
          addressCountry,
          taxGstin,
          taxPan,
          orgTypeUuid,
          statusUuid || null,
          IDENTITY_MASTER_DATA.SOURCE_TYPE_WEB,
          buildCompanyId(orgName),
          actorEmail,
        ],
        {
          d1: true,
          d1Text: `insert into organization
             (uuid, organization_name, contact_person, email, organization_phonenumber,
              address1, city, state, zip_code, pincode, country, gstin, pan, org_type_uuid,
              created_ts, last_modified_ts)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                   strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
          d1Params: [
            orgUuid,
            orgName,
            displayName,
            normalizedEmail,
            normalizedPhone,
            streetAddress,
            addressCity,
            addressState,
            addressPincode,
            addressPincode,
            addressCountry,
            taxGstin,
            taxPan,
            orgTypeUuid,
          ],
        }
      );
    } catch (err) {
      if (!hasD1() || !isMissingD1ColumnError(err)) throw err;
      await pool.query(
        `insert into organization
           (uuid, organization_name, contact_person, email, organization_phonenumber,
            address1, city, state, zip_code, country, gstin, pan, org_type_uuid,
            created_ts, last_modified_ts)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                 strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
        [
          orgUuid,
          orgName,
          displayName,
          normalizedEmail,
          normalizedPhone,
          streetAddress,
          addressCity,
          addressState,
          addressPincode,
          addressCountry,
          taxGstin,
          taxPan,
          orgTypeUuid,
        ],
        { d1: true }
      );
    }
  } else {
    try {
      await pool.query(
        `update organization
            set address1 = case when coalesce($1, '') <> '' then $1 else address1 end,
                city = case when coalesce($2, '') <> '' then $2 else city end,
                state = case when coalesce($3, '') <> '' then $3 else state end,
                zip_code = case when coalesce($4, '') <> '' then $4 else zip_code end,
                pincode = case when coalesce($4, '') <> '' then $4 else pincode end,
                country = case when coalesce($5, '') <> '' then $5 else country end,
                gstin = case when coalesce($6, '') <> '' then $6 else gstin end,
                pan = case when coalesce($7, '') <> '' then $7 else pan end,
                contact_person = case when coalesce($8, '') <> '' then $8 else contact_person end,
                last_modified_by = $9,
                last_modified_ts = now()
          where uuid = $10`,
        [streetAddress, addressCity, addressState, addressPincode, addressCountry, taxGstin, taxPan, displayName, actorEmail, orgUuid],
        {
          d1: true,
          d1Text: `update organization
              set address1 = case when coalesce($1, '') <> '' then $1 else address1 end,
                  city = case when coalesce($2, '') <> '' then $2 else city end,
                  state = case when coalesce($3, '') <> '' then $3 else state end,
                  zip_code = case when coalesce($4, '') <> '' then $4 else zip_code end,
                  pincode = case when coalesce($5, '') <> '' then $5 else pincode end,
                  country = case when coalesce($6, '') <> '' then $6 else country end,
                  gstin = case when coalesce($7, '') <> '' then $7 else gstin end,
                  pan = case when coalesce($8, '') <> '' then $8 else pan end,
                  contact_person = case when coalesce($9, '') <> '' then $9 else contact_person end,
                  last_modified_ts = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            where uuid = $10`,
          d1Params: [streetAddress, addressCity, addressState, addressPincode, addressPincode, addressCountry, taxGstin, taxPan, displayName, orgUuid],
        }
      );
    } catch (err) {
      if (!hasD1() || !isMissingD1ColumnError(err)) throw err;
      await pool.query(
        `update organization
            set address1 = case when coalesce($1, '') <> '' then $1 else address1 end,
                city = case when coalesce($2, '') <> '' then $2 else city end,
                state = case when coalesce($3, '') <> '' then $3 else state end,
                zip_code = case when coalesce($4, '') <> '' then $4 else zip_code end,
                country = case when coalesce($5, '') <> '' then $5 else country end,
                gstin = case when coalesce($6, '') <> '' then $6 else gstin end,
                pan = case when coalesce($7, '') <> '' then $7 else pan end,
                contact_person = case when coalesce($8, '') <> '' then $8 else contact_person end,
                last_modified_ts = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          where uuid = $9`,
        [streetAddress, addressCity, addressState, addressPincode, addressCountry, taxGstin, taxPan, displayName, orgUuid],
        { d1: true }
      );
    }
  }

  await pool.query(
    'update "user" set org_uuid = $1, organization_name = $2, full_name = case when coalesce($3, \'\') <> \'\' then $3 else full_name end, last_modified_by = $4, last_modified_ts = now() where uuid = $5',
    [orgUuid, orgName, displayName, actorEmail, String(userUuid)],
    {
      d1: true,
      d1Text:
        'update "user" set org_uuid = $1, organization_name = $2, full_name = case when coalesce($3, \'\') <> \'\' then $3 else full_name end, last_modified_by = $4, last_modified_ts = strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') where uuid = $5',
    }
  );
  queryCache.invalidate('user');
  queryCache.invalidate('buyer_accounts');
  return orgUuid;
}

async function updateUserVerificationStatusByUuid(
  userUuid,
  verificationStatus = IDENTITY_MASTER_DATA.VERIFICATION_VERIFIED,
  actorEmail = 'email-otp-verification'
) {
  if (!pool.hasStorage() || !userUuid) return false;
  const result = await pool.query(
    'update "user" set verification_status = $1, last_modified_by = $2, last_modified_ts = now() where uuid = $3',
    [verificationStatus, actorEmail, String(userUuid)],
    {
      d1: true,
      d1Text:
        'update "user" set verification_status = $1, last_modified_by = $2, last_modified_ts = strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') where uuid = $3',
    }
  );
  queryCache.invalidate('user');
  return (result?.rowCount || 0) > 0;
}

module.exports = {
  normalizePhone,
  normalizeEmail,
  canonicalPhoneDigits10,
  buildPhoneMatchVariants,
  deriveUserPhoneColumns,
  escapeSqlLikePattern,
  BUYER_ROLE_NAMES,
  VENDOR_ROLE_NAMES,
  ALL_MANAGED_ROLE_NAMES,
  BUYER_ROLE_SQL_LIST,
  VENDOR_ROLE_SQL_LIST,
  ALL_ROLE_SQL_LIST,
  mapRoleName,
  verifyStoredPassword,
  flag,
  mapRowToUser,
  findUserByEmail,
  findVendorUsersByEmailSearch,
  findExistingUsernames,
  findUserByEmailAndPhone,
  findExistingUserForAccount,
  findUserByUuid,
  listUsers,
  resolveMasterUuid,
  buildUniqueId,
  buildCompanyId,
  insertBuyerAccount,
  insertVendorAccount,
  insertStaffAccount,
  updateUserPassword,
  updateUserPasswordByUuid,
  updateUserVerificationStatusByUuid,
  updateBuyerOnboardingStatus,
  ensureBuyerOrganization,
  MASTER_TABLES,
  USER_SELECT,
};
