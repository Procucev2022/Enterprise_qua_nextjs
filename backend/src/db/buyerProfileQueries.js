// ==============================================================================
// BUYER PROFILE QUERIES (Neon PostgreSQL)
// ==============================================================================
// Read/write helpers for the buyer organisation profile: the `organization` row
// whose org type is CLIENT, plus the linked `user` row, plus N rows in
// `org_division_category`. Also serves the `category_division` taxonomy that
// every category picker in the app renders.
//
// Schema facts this module depends on (see schema.sql):
//   - `organization.uuid` and `user.uuid` are application-assigned strings.
//   - Four profile fields exist twice: a legacy column (`refference`, `crn`,
//     `others`, `sub_category`) and a dedicated column added later
//     (`brand_name`, `cin`, `annual_turnover`, `contact_designation`). Migrated
//     rows populated whichever one the writing client used, so reads prefer the
//     dedicated column and fall back to the legacy one, and writes set BOTH.
//     Dropping either side makes some historical rows read as blank.
//   - `org_division_category` carries both `organization_id` and a denormalised
//     `user_id`; the read path scopes by `user_id` with an organisation-scoped
//     fallback for rows written before `user_id` was populated.
//   - `category_division` is the major ("division") / minor ("category") master.
// ==============================================================================

const crypto = require('crypto');
const pool = require('./pool');
const { getD1Binding, getD1HttpClient, batchD1, isD1Overloaded, isRetryableD1Error } = require('./d1Bridge');
const { queryCache } = require('./queryCache');
const { logger } = require('../services/loggerService');

const MAX_CACHED_PROFILES = 250;
const lastKnownProfilesByUserId = new Map();
const lastKnownProfilesByEmail = new Map();

function cloneCachedProfile(profile) {
  return {
    ...profile,
    categories: profile.categories.map((entry) => ({ ...entry })),
  };
}

function trimProfileCache(map) {
  while (map.size > MAX_CACHED_PROFILES) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function rememberProfile(profile) {
  const snapshot = cloneCachedProfile(profile);
  lastKnownProfilesByUserId.set(String(profile.userId), snapshot);
  trimProfileCache(lastKnownProfilesByUserId);
  const emailKey = String(profile.contactEmail || profile.email || '').trim().toLowerCase();
  if (emailKey) {
    lastKnownProfilesByEmail.set(emailKey, snapshot);
    trimProfileCache(lastKnownProfilesByEmail);
  }
}

function forgetProfile({ userId, email } = {}) {
  if (userId) lastKnownProfilesByUserId.delete(String(userId));
  const emailKey = String(email || '').trim().toLowerCase();
  if (emailKey) lastKnownProfilesByEmail.delete(emailKey);
}

function getCachedProfile({ userId, email } = {}) {
  if (userId && lastKnownProfilesByUserId.has(String(userId))) {
    return cloneCachedProfile(lastKnownProfilesByUserId.get(String(userId)));
  }
  const emailKey = String(email || '').trim().toLowerCase();
  if (emailKey && lastKnownProfilesByEmail.has(emailKey)) {
    return cloneCachedProfile(lastKnownProfilesByEmail.get(emailKey));
  }
  return null;
}

function resetProfileFallbackCache() {
  lastKnownProfilesByUserId.clear();
  lastKnownProfilesByEmail.clear();
}

function hasD1() {
  return Boolean(getD1Binding() || getD1HttpClient());
}

const { BUYER_PROFILE_CONFIG } = require('../config/constants');

/**
 * Trim a value read from the database, mapping NULL to an empty string.
 *
 * The profile form binds every field to a controlled input, so a null would
 * render as the literal "null" and then be saved back as that string.
 */
function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/**
 * Pick the dedicated column when populated, else the legacy alias.
 */
function preferred(dedicated, legacy) {
  const first = text(dedicated);
  return first !== '' ? first : text(legacy);
}

/**
 * Rewrite the rupee sign to an ASCII currency code before storage.
 *
 * Retained after the move to Postgres for consistency with the values already
 * stored: `annual_turnover` rows migrated from the previous schema hold
 * "INR 180 Cr" rather than "₹180 Cr", and the field is displayed verbatim in a
 * text input, so mixing the two forms would show the same figure two ways.
 *
 * Runs of whitespace are collapsed afterwards: because the replacement ends in a
 * space, the common input "₹ 180 Cr" would otherwise become "INR  180 Cr" with a
 * double space. Collapsing is safe — the column is free-form display text.
 */
function normalizeTurnover(value) {
  const raw = text(value);
  if (raw === '') return '';
  const { CURRENCY_SYMBOL, CURRENCY_REPLACEMENT } = BUYER_PROFILE_CONFIG;
  return raw.split(CURRENCY_SYMBOL).join(CURRENCY_REPLACEMENT).replace(/\s+/g, ' ').trim();
}

/**
 * Trim selected categories and collapse duplicate major/minor pairs without
 * changing the display spelling of the first entry.
 */
function normalizeCategories(categories) {
  if (!Array.isArray(categories)) return [];

  const seen = new Set();
  return categories.reduce((result, entry) => {
    const major = text(entry && entry.major);
    const minor = text(entry && entry.minor);
    if (!major || !minor) return result;

    const key = `${major.toLowerCase()}\u0000${minor.toLowerCase()}`;
    if (seen.has(key)) return result;
    seen.add(key);
    result.push({ major, minor });
    return result;
  }, []);
}

/**
 * Shape a joined user + organization row into the profile the API returns.
 *
 * The account's own login email and mobile number are taken from the `user` row
 * rather than the organisation: they are the authoritative contact details, and
 * the profile screen shows them read-only.
 */
function mapRowToProfile(row) {
  if (!row) return null;
  return {
    organizationId: row.org_uuid,
    userId: row.user_uuid,

    // Section 1 — legal entity and tax registration
    companyName: text(row.organization_name),
    brandName: preferred(row.brand_name, row.refference),
    organizationType: text(row.type),
    panNumber: text(row.pan),
    gstNumber: text(row.gstin),
    cinNumber: preferred(row.cin, row.crn),
    website: text(row.website),
    annualTurnover: preferred(row.annual_turnover, row.others),

    // Section 2 — registered corporate address
    street: text(row.address1),
    city: text(row.city),
    state: text(row.state),
    pincode: text(row.zip_code) || text(row.pincode),
    country: text(row.country),

    // Section 3 — primary procurement contact. Name falls back to the account
    // holder's name so a profile that has never been saved is not blank.
    contactName: text(row.contact_person) || text(row.full_name),
    contactDesignation: preferred(row.contact_designation, row.sub_category),
    contactEmail: text(row.username) || text(row.user_email) || text(row.email),
    contactPhone: text(row.phone) || text(row.organization_phonenumber),

    // Live subscription mode fields (from user or organization row)
    mode: preferred(row.user_mode, row.org_mode) || null,
    subscriptionMode: preferred(row.user_subscription_mode, row.org_subscription_mode) || null,

    // Populated by loadCategories() — the caller joins them in.
    categories: [],
  };
}

const PROFILE_USER_COLUMNS = [
  { col: 'uuid', alias: 'user_uuid' },
  { col: 'username' },
  { col: 'email', alias: 'user_email' },
  { col: 'full_name' },
  { col: 'phone' },
  { col: 'org_uuid' },
  { col: 'mode', alias: 'user_mode' },
  { col: 'subscription_mode', alias: 'user_subscription_mode' },
];

const PROFILE_ORG_COLUMNS = [
  'organization_name',
  'brand_name',
  'refference',
  'type',
  'pan',
  'gstin',
  'cin',
  'crn',
  'website',
  'annual_turnover',
  'others',
  'address1',
  'city',
  'state',
  'zip_code',
  'pincode',
  'country',
  'contact_person',
  'contact_designation',
  'sub_category',
  'email',
  'organization_phonenumber',
  { col: 'mode', alias: 'org_mode' },
  { col: 'subscription_mode', alias: 'org_subscription_mode' },
];

function buildD1ProfileSelect(schemaColumns = null) {
  if (!schemaColumns) return PROFILE_SELECT;
  const userCols = schemaColumns.user || null;
  const orgCols = schemaColumns.organization || null;
  const selectCols = [];

  PROFILE_USER_COLUMNS.forEach(({ col, alias }) => {
    const present = !userCols || userCols.has(col);
    const expr = present ? `u.${col}` : 'null';
    selectCols.push(alias ? `${expr} as ${alias}` : present ? expr : `null as ${col}`);
  });

  PROFILE_ORG_COLUMNS.forEach((entry) => {
    const col = typeof entry === 'string' ? entry : entry.col;
    const alias = typeof entry === 'string' ? null : entry.alias;
    const present = !orgCols || orgCols.has(col);
    const expr = present ? `o.${col}` : 'null';
    selectCols.push(alias ? `${expr} as ${alias}` : present ? expr : `null as ${col}`);
  });

  return `
  select ${selectCols.join(',\n         ')}
    from "user" u
    left join organization o on o.uuid = u.org_uuid
`;
}

async function runProfileSelect(buildQuery, params, options = {}) {
  const defaultPgSql = buildQuery(PROFILE_SELECT, null, false);
  const defaultD1Sql = buildQuery(PROFILE_SELECT, null, true);
  try {
    return await pool.rows(defaultPgSql, params, {
      ...options,
      ...(defaultD1Sql !== defaultPgSql ? { d1Text: defaultD1Sql } : {}),
    });
  } catch (err) {
    const db = getD1Binding() || getD1HttpClient();
    if (!db || !isMissingD1ColumnError(err)) {
      throw err;
    }
    const schemaColumns = await inspectD1TableColumns(db);
    if (!schemaColumns) throw err;
    const alignedSelect = buildD1ProfileSelect(schemaColumns);
    const retrySql = buildQuery(alignedSelect, schemaColumns, true);
    if (retrySql === defaultD1Sql) throw err;
    logger.warn('Retrying D1 buyer profile read using verified schema columns', {
      error: err.message,
    }, 'BUYER_PROFILE_D1');
    return pool.rows(retrySql, params, {
      ...options,
      d1: true,
      d1Text: retrySql,
      useCache: false,
    });
  }
}

const PROFILE_SELECT = `
  select u.uuid          as user_uuid,
         u.username,
         u.email         as user_email,
         u.full_name,
         u.phone,
         u.org_uuid,
         u.mode          as user_mode,
         u.subscription_mode as user_subscription_mode,
         o.organization_name,
         o.brand_name, o.refference,
         o.type,
         o.pan, o.gstin,
         o.cin, o.crn,
         o.website,
         o.annual_turnover, o.others,
         o.address1, o.city, o.state, o.zip_code, o.pincode, o.country,
         o.contact_person,
         o.contact_designation, o.sub_category,
         o.email,
         o.organization_phonenumber,
         o.mode          as org_mode,
         o.subscription_mode as org_subscription_mode
    from "user" u
    left join organization o on o.uuid = u.org_uuid
`;

/**
 * Load the procurement categories selected against a buyer.
 *
 * Scoped by `user_id` first, which attributes the most recent edit. Rows created
 * before `user_id` was populated only carry `organization_id`, so an
 * organisation-scoped read is used as a fallback rather than showing an
 * established buyer an empty selection.
 */
async function loadCategories(organizationId, userId) {
  if (!organizationId && !userId) return [];

  let rows = [];
  if (userId) {
    rows = await pool.rows(
      `select division, category from org_division_category
        where user_id = $1 and is_active = true
          and division is not null and trim(division) <> ''
          and category is not null and trim(category) <> ''
        order by division, category`,
      [userId],
      { d1: true, useCache: true, tag: 'buyer_accounts', ttlMs: 60000 }
    );
  }

  if (rows.length === 0 && organizationId) {
    rows = await pool.rows(
      `select division, category from org_division_category
        where organization_id = $1 and is_active = true
          and division is not null and trim(division) <> ''
          and category is not null and trim(category) <> ''
        order by division, category`,
      [organizationId],
      { d1: true, useCache: true, tag: 'buyer_accounts', ttlMs: 60000 }
    );
  }

  return normalizeCategories(rows.map((row) => ({ major: row.division, minor: row.category })));
}

/**
 * Load the buyer profile for a signed-in user id.
 *
 * Returns a discriminated result rather than throwing, so the service can map
 * "no such user" and "user has no organisation" onto different HTTP statuses and
 * different remediation advice.
 */
async function hydrateFoundProfile(row, { swallowAllCategoryErrors = false, includeCategories = true } = {}) {
  const profile = mapRowToProfile(row);
  if (!includeCategories) {
    return { found: true, profile };
  }
  try {
    profile.categories = await loadCategories(profile.organizationId, profile.userId);
  } catch (catErr) {
    if (!swallowAllCategoryErrors && !isRetryableD1Error(catErr) && !isD1Overloaded()) {
      throw catErr;
    }
    const cached = getCachedProfile({ userId: profile.userId, email: profile.contactEmail });
    profile.categories = cached ? cached.categories : [];
  }
  rememberProfile(profile);
  return { found: true, profile };
}

function tryOverloadCachedProfile(err, lookup, operation, context = {}) {
  if (!isRetryableD1Error(err) && !isD1Overloaded()) return null;
  const cached = getCachedProfile(lookup);
  if (!cached) return null;
  logger.warn(`Serving cached buyer profile ${operation} during transient D1 overload`, {
    ...context,
    error: err.message,
  }, 'BUYER_PROFILE_QUERIES');
  return { found: true, profile: cached };
}

async function findProfileByUserId(userId, options = {}) {
  if (!userId) return { found: false, reason: 'NO_USER_ID' };
  const includeCategories = options?.includeCategories !== false;

  let rows;
  try {
    rows = await runProfileSelect(
      (selectClause) => `${selectClause} where u.uuid = $1 limit 1`,
      [userId],
      {
        d1: true,
        useCache: true,
        tag: 'buyer_accounts',
        ttlMs: 60000,
      }
    );
  } catch (err) {
    const cachedResult = tryOverloadCachedProfile(err, { userId }, 'read', { userId });
    if (cachedResult) return cachedResult;
    throw err;
  }

  if (rows.length === 0) {
    forgetProfile({ userId });
    return { found: false, reason: 'USER_NOT_FOUND' };
  }
  if (!rows[0].org_uuid) {
    forgetProfile({ userId });
    return { found: false, reason: 'ORG_NOT_LINKED' };
  }

  return hydrateFoundProfile(rows[0], { includeCategories });
}

/**
 * Load the buyer profile by any known identifier (email, organization name, orgId, or userId).
 * Used by Category Managers, Admins, and system lookups to inspect full buyer profile data.
 */
async function findProfileByIdentifier({ email, organizationName, organizationId, userId } = {}) {
  if (!email && !organizationName && !organizationId && !userId) {
    return { found: false, reason: 'NO_IDENTIFIER' };
  }

  // 1. Resolve exact user identity first (userId or email) to prevent multi-user organization bleeding
  if (userId || email) {
    const userConditions = [];
    const d1UserConditions = [];
    const userParams = [];
    let idx = 1;
    if (userId) {
      userConditions.push(`u.uuid = $${idx}`);
      d1UserConditions.push(`u.uuid = $${idx}`);
      userParams.push(userId);
      idx++;
    }
    if (email) {
      const cleanEmail = email.trim().toLowerCase();
      userConditions.push(`(lower(u.username) = $${idx} or lower(u.email) = $${idx} or lower(o.email) = $${idx})`);
      // Query the indexed lower(u.username) expression directly on D1 so SQLite uses
      // idx_user_username_lower_phone instead of scanning all user rows across unindexed u.email / COLLATE NOCASE.
      d1UserConditions.push(`lower(u.username) = $${idx}`);
      userParams.push(cleanEmail);
      idx++;
    }
    const buildUserQuery = (selectClause, schemaColumns, isD1) => {
      const conditions = isD1 ? d1UserConditions : userConditions;
      const userCols = schemaColumns?.user || null;
      const canOrderMeta = !userCols || (userCols.has('is_active') && userCols.has('created_ts'));
      const orderParts = [];
      if (userId) orderParts.push('(case when u.uuid = $1 then 0 else 1 end)');
      if (canOrderMeta) orderParts.push('u.is_active desc', 'u.created_ts desc');
      const orderClause = orderParts.length > 0 ? ` order by ${orderParts.join(', ')}` : '';
      return `${selectClause} where ${conditions.join(' or ')}${orderClause} limit 1`;
    };
    try {
      const rows = await runProfileSelect(buildUserQuery, userParams, {
        d1: true,
        useCache: true,
        tag: 'buyer_accounts',
        ttlMs: 60000,
      });
      if (rows && rows.length > 0) {
        return hydrateFoundProfile(rows[0], { swallowAllCategoryErrors: true });
      }
    } catch (err) {
      const cachedResult = tryOverloadCachedProfile(err, { userId, email }, 'lookup', { userId, email });
      if (cachedResult) return cachedResult;
      return { found: false, reason: 'DB_ERROR', error: err.message };
    }
  }

  // 2. Explicit fallback to organization-level identifiers (organizationId or organizationName or org email).
  // Skip unindexed fallback scans while D1 is already in an overload window to avoid worsening row-read pressure.
  if (isD1Overloaded() && !organizationId && !organizationName) {
    const cached = getCachedProfile({ userId, email });
    return cached ? { found: true, profile: cached } : { found: false, reason: 'USER_NOT_FOUND' };
  }
  const orgConditions = [];
  const d1OrgConditions = [];
  const orgParams = [];
  let idx = 1;
  if (organizationId) {
    orgConditions.push(`o.uuid = $${idx}`);
    d1OrgConditions.push(`o.uuid = $${idx}`);
    orgParams.push(organizationId);
    idx++;
  }
  if (organizationName) {
    orgConditions.push(`lower(o.organization_name) = lower($${idx})`);
    d1OrgConditions.push(`o.organization_name = $${idx} COLLATE NOCASE`);
    orgParams.push(organizationName.trim());
    idx++;
  }
  if (email && !organizationId && !organizationName) {
    orgConditions.push(`(lower(o.email) = lower($${idx}) or lower(u.email) = lower($${idx}))`);
    d1OrgConditions.push(`(o.email = $${idx} COLLATE NOCASE or u.email = $${idx} COLLATE NOCASE)`);
    orgParams.push(email.trim());
    idx++;
  }
  if (orgConditions.length > 0) {
    const buildOrgQuery = (selectClause, schemaColumns, isD1) => {
      const conditions = isD1 ? d1OrgConditions : orgConditions;
      const orgCols = schemaColumns?.organization || null;
      const userCols = schemaColumns?.user || null;
      let resolvedConditions = conditions;
      if (isD1 && userCols && !userCols.has('email') && email && !organizationId && !organizationName) {
        resolvedConditions = [`o.email = $${orgParams.length} COLLATE NOCASE`];
      }
      const orderParts = [];
      if (!orgCols || (orgCols.has('gstin') && orgCols.has('address1'))) {
        orderParts.push("(case when coalesce(o.gstin, '') <> '' or coalesce(o.address1, '') <> '' then 0 else 1 end)");
      }
      if (!orgCols || orgCols.has('created_ts')) {
        orderParts.push('o.created_ts desc');
      }
      const orderClause = orderParts.length > 0 ? ` order by ${orderParts.join(', ')}` : '';
      return `${selectClause} where ${resolvedConditions.join(' or ')}${orderClause} limit 1`;
    };
    try {
      const rows = await runProfileSelect(buildOrgQuery, orgParams, {
        d1: true,
        useCache: true,
        tag: 'buyer_accounts',
        ttlMs: 60000,
      });
      if (rows && rows.length > 0) {
        return hydrateFoundProfile(rows[0], { swallowAllCategoryErrors: true });
      }
    } catch (err) {
      const cachedResult = tryOverloadCachedProfile(err, { userId, email }, 'org fallback', { email, organizationId });
      if (cachedResult) return cachedResult;
      return { found: false, reason: 'DB_ERROR', error: err.message };
    }
  }

  forgetProfile({ userId, email });
  return { found: false, reason: 'USER_NOT_FOUND' };
}

// Columns written by a profile save, in the order the UPDATE below binds them.
// Each entry maps one API field onto the column(s) that hold it. `aliasColumn`
// is the legacy column that must be kept in step.
const PROFILE_COLUMN_MAP = [
  { field: 'companyName', column: 'organization_name' },
  { field: 'brandName', column: 'brand_name', aliasColumn: 'refference' },
  { field: 'organizationType', column: 'type' },
  { field: 'panNumber', column: 'pan', transform: (v) => v.toUpperCase() },
  { field: 'gstNumber', column: 'gstin', transform: (v) => v.toUpperCase() },
  { field: 'cinNumber', column: 'cin', aliasColumn: 'crn', transform: (v) => v.toUpperCase() },
  { field: 'website', column: 'website' },
  { field: 'annualTurnover', column: 'annual_turnover', aliasColumn: 'others', transform: normalizeTurnover },
  { field: 'street', column: 'address1' },
  { field: 'city', column: 'city' },
  { field: 'state', column: 'state' },
  { field: 'pincode', column: 'zip_code', aliasColumn: 'pincode' },
  { field: 'country', column: 'country' },
  { field: 'contactName', column: 'contact_person' },
  { field: 'contactDesignation', column: 'contact_designation', aliasColumn: 'sub_category' },
];

/**
 * Build the SET clause for a profile update from the fields actually supplied.
 *
 * Null-skip semantics: a field the caller omitted is left untouched rather than
 * overwritten with null. That matters because the `organization` row carries
 * vendor, subscription and status columns this endpoint has no business clearing,
 * and because a client that renders a subset of the form must not wipe the fields
 * it does not show.
 *
 * An explicit empty string IS applied, so a buyer can clear a field they had
 * previously filled in.
 *
 * `startIndex` is where this clause's positional parameters begin, so the caller
 * can append its own ($n for the actor, $n+1 for the uuid) without renumbering.
 */
function buildProfileUpdate(patch, startIndex = 1) {
  const assignments = [];
  const params = [];
  let next = startIndex;

  PROFILE_COLUMN_MAP.forEach(({ field, column, aliasColumn, transform }) => {
    const incoming = patch[field];
    if (incoming === undefined || incoming === null) return;

    const value = transform ? transform(text(incoming)) : text(incoming);
    assignments.push(`${column} = $${next}`);
    params.push(value);
    next += 1;

    if (aliasColumn) {
      assignments.push(`${aliasColumn} = $${next}`);
      params.push(value);
      next += 1;
    }
  });

  return { assignments, params, nextIndex: next };
}

/**
 * Replace the category selection for a buyer.
 *
 * Delete-then-insert rather than a merge, so a de-selection actually takes
 * effect. The delete is organisation-wide, not per-user: a procurement scope
 * belongs to the organisation and the RFQ distribution engine reads it
 * organisation-scoped, so replacing only the saving user's rows would leave a
 * second user's stale rows steering RFQ fan-out after the scope had been
 * narrowed. Rows are still stamped with `user_id` so the read path can attribute
 * the most recent edit.
 *
 * An empty array clears the selection, which is what makes an over-broad scope
 * correctable.
 */
async function replaceCategories(client, organizationId, userId, categories) {
  // Serialize concurrent profile saves for one organization. Without a row
  // lock, two transactions that both start with an empty category set can each
  // delete zero rows and then insert duplicate copies of the same selection.
  await client.query('select uuid from organization where uuid = $1 for update', [organizationId]);
  await client.query('delete from org_division_category where organization_id = $1', [organizationId]);
  if (userId) {
    await client.query('delete from org_division_category where user_id = $1', [userId]);
  }

  const normalizedCategories = normalizeCategories(categories);
  if (normalizedCategories.length === 0) return 0;

  // One multi-row INSERT rather than one statement per category: a 10-category
  // selection is 10 network round trips to Neon otherwise, inside a transaction
  // that holds a connection open for all of them.
  const params = [];
  const tuples = normalizedCategories.map((entry) => {
    const base = params.length;
    params.push(
      crypto.randomUUID(),
      text(entry.major),
      text(entry.minor),
      organizationId,
      userId || null
    );
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, true, now())`;
  });

  await client.query(
    `insert into org_division_category
       (uuid, division, category, organization_id, user_id, is_active, created_ts)
     values ${tuples.join(', ')}`,
    params
  );

  return normalizedCategories.length;
}

/**
 * Build D1 category replacement statements for updateProfile's atomic batch.
 * Every insert has an organization existence guard. Each row uses its own
 * single-row INSERT SELECT inside the atomic `db.batch()` call rather than
 * `UNION ALL` compound selects, which hit D1's low SQLITE_MAX_COMPOUND_SELECT
 * compile limit (`D1_ERROR: too many terms in compound SELECT`).
 */
function buildD1CategoryStatements(organizationId, userId, categories) {
  const statements = [{
    text: `delete from org_division_category
            where organization_id = $1
              and exists (select 1 from organization where uuid = $1)`,
    params: [organizationId],
  }];
  if (userId) {
    statements.push({
      text: `delete from org_division_category
              where user_id = $1
                and exists (select 1 from organization where uuid = $2)`,
      params: [userId, organizationId],
    });
  }

  const normalizedCategories = normalizeCategories(categories);
  normalizedCategories.forEach((entry) => {
    statements.push({
      text: `insert into org_division_category
               (uuid, division, category, organization_id, user_id, is_active, created_ts)
             select $1, $2, $3, $4, $5, true, strftime('%Y-%m-%dT%H:%M:%fZ','now')
              where exists (select 1 from organization where uuid = $4)`,
      params: [crypto.randomUUID(), entry.major, entry.minor, organizationId, userId || null],
    });
  });

  return { statements, categoryCount: normalizedCategories.length };
}

function buildD1ProfileUpdateClause(patch, orgCols = null) {
  if (!orgCols) return buildProfileUpdate(patch);

  const assignments = [];
  const params = [];
  let next = 1;

  PROFILE_COLUMN_MAP.forEach(({ field, column, aliasColumn, transform }) => {
    const incoming = patch ? patch[field] : undefined;
    if (incoming === undefined || incoming === null) return;
    if (!orgCols.has(column)) return;

    const value = transform ? transform(text(incoming)) : text(incoming);
    assignments.push(`${column} = $${next}`);
    params.push(value);
    next += 1;

    if (aliasColumn && orgCols.has(aliasColumn)) {
      assignments.push(`${aliasColumn} = $${next}`);
      params.push(value);
      next += 1;
    }
  });

  return { assignments, params, nextIndex: next };
}

function buildD1ProfileMutations({ organizationId, userId, patch, categories, actor }, schemaColumns = null) {
  const orgCols = schemaColumns?.organization || null;
  const userCols = schemaColumns?.user || null;
  const statements = [];
  const { assignments, params, nextIndex } = buildD1ProfileUpdateClause(patch, orgCols);
  if (assignments.length > 0) {
    let paramIndex = nextIndex;
    if (!orgCols || orgCols.has('last_modified_by')) {
      assignments.push(`last_modified_by = $${paramIndex}`);
      params.push(actor || 'enterprise-workspace');
      paramIndex += 1;
    }
    if (!orgCols || orgCols.has('last_modified_ts')) {
      assignments.push(`last_modified_ts = strftime('%Y-%m-%dT%H:%M:%fZ','now')`);
    }
    params.push(organizationId);
    statements.push({
      text: `update organization set ${assignments.join(', ')} where uuid = $${paramIndex}`,
      params,
    });
  }

  if (userId && patch.contactName !== undefined && patch.contactName !== null) {
    const contactName = text(patch.contactName);
    if (contactName !== '' && (!userCols || userCols.has('full_name'))) {
      const userAssignments = ['full_name = $1'];
      const userParams = [contactName];
      let userIndex = 2;
      if (!userCols || userCols.has('last_modified_by')) {
        userAssignments.push(`last_modified_by = $${userIndex}`);
        userParams.push(actor || 'enterprise-workspace');
        userIndex += 1;
      }
      if (!userCols || userCols.has('last_modified_ts')) {
        userAssignments.push(`last_modified_ts = strftime('%Y-%m-%dT%H:%M:%fZ','now')`);
      }
      const userWhereUuidIndex = userIndex;
      const orgExistsUuidIndex = userIndex + 1;
      userParams.push(userId, organizationId);
      statements.push({
        text: `update "user" set ${userAssignments.join(', ')}
              where uuid = $${userWhereUuidIndex}
                and exists (select 1 from organization where uuid = $${orgExistsUuidIndex})`,
        params: userParams,
      });
    }
  }

  let categoryCount = null;
  if (categories !== undefined) {
    const categoryWrite = buildD1CategoryStatements(organizationId, userId, categories);
    statements.push(...categoryWrite.statements);
    categoryCount = categoryWrite.categoryCount;
  }

  return { statements, fieldsUpdated: assignments.length, categoryCount };
}

function isMissingD1ColumnError(err) {
  return /no such column:|has no column named/i.test(String(err?.message || ''));
}

async function inspectD1TableColumns(db) {
  const results = await batchD1(db, [
    { text: 'PRAGMA table_info(organization)', params: [] },
    { text: 'PRAGMA table_info("user")', params: [] },
  ]);
  const toColumnSet = (rows) => new Set(
    (rows || []).map((row) => String(row?.name || '').trim().toLowerCase()).filter(Boolean)
  );
  const orgCols = toColumnSet(results?.[0]?.rows);
  const userCols = toColumnSet(results?.[1]?.rows);
  if (orgCols.size === 0) return null;
  return {
    organization: orgCols,
    user: userCols.size > 0 ? userCols : null,
  };
}

async function updateProfileInD1({ organizationId, userId, patch, categories, actor }) {
  let plan = buildD1ProfileMutations({ organizationId, userId, patch, categories, actor });
  const d1Binding = getD1Binding();

  if (!d1Binding) {
    const existing = await pool.query('select uuid from organization where uuid = $1 limit 1', [organizationId], {
      d1: true,
    });
    if (existing.rows.length === 0) return { updated: false, reason: 'ORG_NOT_FOUND' };
    if (plan.statements.length === 1) {
      try {
        await pool.query(plan.statements[0].text, plan.statements[0].params, { d1: true });
      } catch (err) {
        if (!isMissingD1ColumnError(err)) throw err;
        const schemaColumns = await inspectD1TableColumns(getD1HttpClient());
        if (!schemaColumns) throw err;
        const alignedPlan = buildD1ProfileMutations(
          { organizationId, userId, patch, categories, actor },
          schemaColumns
        );
        if (
          alignedPlan.statements.length === 0 ||
          alignedPlan.statements[0].text === plan.statements[0].text
        ) {
          throw err;
        }
        plan = alignedPlan;
        await pool.query(plan.statements[0].text, plan.statements[0].params, { d1: true });
      }
      queryCache.invalidate('buyer_accounts');
      queryCache.invalidate('user');
      forgetProfile({ userId, email: actor });
      return { updated: true, fieldsUpdated: plan.fieldsUpdated, categoryCount: plan.categoryCount };
    }
  }

  const db = d1Binding || getD1HttpClient();
  const startedAt = Date.now();
  let statements = [
    { text: 'select uuid from organization where uuid = $1 limit 1', params: [organizationId] },
    ...plan.statements,
  ];
  try {
    let results;
    try {
      results = await batchD1(db, statements);
    } catch (err) {
      if (!isMissingD1ColumnError(err)) throw err;
      const schemaColumns = await inspectD1TableColumns(db);
      if (!schemaColumns) throw err;
      const alignedPlan = buildD1ProfileMutations(
        { organizationId, userId, patch, categories, actor },
        schemaColumns
      );
      const alignedStatements = [
        { text: 'select uuid from organization where uuid = $1 limit 1', params: [organizationId] },
        ...alignedPlan.statements,
      ];
      if (alignedStatements.map((s) => s.text).join('\n') === statements.map((s) => s.text).join('\n')) {
        throw err;
      }
      logger.warn('Retrying atomic D1 buyer profile update using verified schema columns', {
        operation: 'updateBuyerProfile',
        organizationId,
        error: err.message,
      }, 'BUYER_PROFILE_D1');
      plan = alignedPlan;
      statements = alignedStatements;
      results = await batchD1(db, statements);
    }
    const durationMs = Date.now() - startedAt;
    if (!results[0]?.rows?.[0]) return { updated: false, reason: 'ORG_NOT_FOUND' };

    pool.queryAuditor.auditQuery(statements.map(({ text }) => text).join('; '), [], durationMs, false);
    logger.info('Atomic D1 buyer profile update completed', {
      operation: 'updateBuyerProfile',
      organizationId,
      statementCount: statements.length,
      categoryCount: plan.categoryCount,
      durationMs,
    }, 'BUYER_PROFILE_D1');
    queryCache.invalidate('buyer_accounts');
    queryCache.invalidate('user');
    forgetProfile({ userId, email: actor });
    return { updated: true, fieldsUpdated: plan.fieldsUpdated, categoryCount: plan.categoryCount };
  } catch (err) {
    logger.error('Atomic D1 buyer profile update failed', {
      error: err,
      operation: 'updateBuyerProfile',
      organizationId,
      statementCount: statements.length,
      durationMs: Date.now() - startedAt,
    }, 'BUYER_PROFILE_D1');
    throw err;
  }
}

/**
 * Persist a buyer organisation profile and its category selection.
 *
 * Runs as one transaction so a failure part-way cannot leave the organisation
 * updated but its categories half-replaced.
 *
 * Also writes `user.full_name` from the contact name, which other screens depend
 * on: the account holder's display name is read from that column, so omitting it
 * would make the profile disagree with the name shown in the header.
 */
async function updateProfile({ organizationId, userId, patch, categories, actor }) {
  if (!pool.hasStorage()) {
    throw new Error(pool.NOT_CONFIGURED_MESSAGE);
  }
  if (!organizationId) {
    throw new Error('organizationId is required to update a buyer profile.');
  }

  // A D1 Worker batch executes the existence check and all profile/category
  // writes atomically, so an insert error cannot leave the profile half saved.
  if (hasD1()) {
    return updateProfileInD1({ organizationId, userId, patch, categories, actor });
  }

  return pool.withTransaction(async (client) => {
    const existing = await client.query('select uuid from organization where uuid = $1 limit 1', [
      organizationId,
    ]);
    if (existing.rows.length === 0) {
      // Returned rather than thrown so the caller can answer 404 instead of 500.
      // withTransaction commits an empty transaction here, which is a no-op.
      return { updated: false, reason: 'ORG_NOT_FOUND' };
    }

    const { assignments, params, nextIndex } = buildProfileUpdate(patch);
    if (assignments.length > 0) {
      const actorIndex = nextIndex;
      const uuidIndex = nextIndex + 1;
      assignments.push(`last_modified_by = $${actorIndex}`, 'last_modified_ts = now()');
      params.push(actor || 'enterprise-workspace', organizationId);
      await client.query(
        `update organization set ${assignments.join(', ')} where uuid = $${uuidIndex}`,
        params
      );
    }

    // Keep the account holder's display name in step with the contact name.
    if (userId && patch.contactName !== undefined && patch.contactName !== null) {
      const contactName = text(patch.contactName);
      if (contactName !== '') {
        await client.query(
          'update "user" set full_name = $1, last_modified_by = $2, last_modified_ts = now() where uuid = $3',
          [contactName, actor || 'enterprise-workspace', userId]
        );
      }
    }

    let categoryCount = null;
    if (categories !== undefined) {
      categoryCount = await replaceCategories(client, organizationId, userId, categories);
    }

    queryCache.invalidate('buyer_accounts');
    queryCache.invalidate('user');
    forgetProfile({ userId, email: actor });
    return { updated: true, fieldsUpdated: assignments.length, categoryCount };
  });
}

/**
 * Load the major/minor procurement taxonomy from the master table.
 *
 * Returned in one shape the category tree can render directly. The whole master
 * is a few hundred short rows, so fetching it per-division — which is what the
 * old client did, one request per division — cost 14 round trips to render one
 * picker.
 *
 * Ordering is taken from the data rather than imposed here:
 *   - divisions by the earliest `created_ts` in each, which is the order the
 *     master was loaded and the order buyers have always seen (Civil Works
 *     first, not the alphabetical "CAPEX" first)
 *   - categories alphabetically within a division
 *
 * Rows with a blank division exist in the master and are skipped: they have no
 * major category to group under, so they cannot be displayed or selected.
 */
async function findCategoryTaxonomy() {
  // category_division has already been ported to D1 (see d1Bridge.js) — this
  // opts into it explicitly. On D1, a single pass reading (division, category, created_ts)
  // avoids the self-join scan (cutting rows read in half from ~936 to ~468) and orders
  // divisions in JS by earliest created_ts, then categories alphabetically.
  const d1SinglePassSql = `select division, category, created_ts
       from category_division
      where division is not null and division <> ''
        and category is not null and category <> ''`;
  const rows = await pool.rows(
    `select cd.division, cd.category
       from category_division cd
       join (
         select division, min(created_ts) as first_seen
           from category_division
          where division is not null and division <> ''
          group by division
       ) ord on ord.division = cd.division
      where cd.division is not null and cd.division <> ''
        and cd.category is not null and cd.category <> ''
      order by ord.first_seen, cd.division, cd.category`,
    [],
    { d1: true, d1Text: d1SinglePassSql, useCache: true, tag: 'taxonomy', ttlMs: 300000 }
  );

  // When created_ts is present (D1 single-pass read), reproduce the exact Postgres ordering:
  // divisions by earliest created_ts, then division name, then category name.
  const hasCreatedTs = rows.some((row) => row && row.created_ts !== undefined && row.created_ts !== null);
  let orderedRows = rows;
  if (hasCreatedTs) {
    const firstSeenByDivision = new Map();
    rows.forEach((row) => {
      const div = text(row && row.division);
      if (!div) return;
      const ts = row.created_ts == null ? '' : String(row.created_ts);
      const prev = firstSeenByDivision.get(div);
      if (prev === undefined || (ts && (!prev || ts < prev))) {
        firstSeenByDivision.set(div, ts);
      }
    });
    orderedRows = [...rows].sort((a, b) => {
      const divA = text(a && a.division);
      const divB = text(b && b.division);
      const fsA = firstSeenByDivision.get(divA) || '';
      const fsB = firstSeenByDivision.get(divB) || '';
      if (fsA !== fsB) return fsA < fsB ? -1 : 1;
      if (divA !== divB) return divA < divB ? -1 : 1;
      const catA = text(a && a.category);
      const catB = text(b && b.category);
      return catA < catB ? -1 : catA > catB ? 1 : 0;
    });
  }

  const byDivision = new Map();
  orderedRows.forEach((row) => {
    let major = text(row.division);
    const minor = text(row.category);
    if (major === '' || minor === '') return;

    // Replace legacy single 'New Category' with 'Others – New Product' and 'Others – New Service'
    const majorKey = major.trim().replace(/[–—]/g, '-').toLowerCase();
    if (majorKey === 'new category-product' || majorKey === 'new category product' || majorKey === 'others - new product') {
      major = 'Others – New Product';
    } else if (majorKey === 'new category-service' || majorKey === 'new category service' || majorKey === 'others - new service') {
      major = 'Others – New Service';
    } else if (majorKey === 'new category') {
      major = 'Others – New Product';
    }

    if (!byDivision.has(major)) byDivision.set(major, []);
    const minors = byDivision.get(major);
    // The master contains near-duplicate rows differing only by case or spacing;
    // showing the same checkbox twice would let one selection appear unselected.
    if (!minors.some((existing) => existing.toLowerCase() === minor.toLowerCase())) {
      minors.push(minor);
    }
  });

  // Ensure 'Others – New Service' is also present if 'Others – New Product' is added
  if (byDivision.has('Others – New Product') && !byDivision.has('Others – New Service')) {
    byDivision.set('Others – New Service', [
      'Consulting',
      'Maintenance & AMC',
      'Installation & Fabrication',
      'Inspection & Testing',
      'Calibration Services',
      'Appliances Services',
      'Drone Surveys',
      'Warehousing',
      'Waste Management',
    ]);
  }

  return Array.from(byDivision.entries()).map(([majorCategory, minorCategories]) => ({
    majorCategory,
    minorCategories,
  }));
}

const DISPATCH_TEMPLATE_TYPES = ['category_mapped', 'self_map_required'];

/**
 * Both of an organisation's vendor-onboarding email templates, keyed by type.
 * A missing type means the caller should fall back to the hardcoded default
 * wording — see mailerService.buildVendorCategoryMappingEmail /
 * buildVendorSelfMappingEmail.
 */
async function getDispatchTemplates(organizationId) {
  if (!pool.hasStorage() || !organizationId) return {};
  const rows = await pool.rows(
    `select template_type, subject, message
       from vendor_dispatch_templates
      where organization_id = $1`,
    [organizationId],
    { d1: true, useCache: true, tag: 'vendor_dispatch_templates', ttlMs: 60000 }
  );
  const byType = {};
  rows.forEach((row) => {
    byType[row.template_type] = {
      subject: text(row.subject) || null,
      message: text(row.message) || null,
    };
  });
  return byType;
}

/**
 * Save (or clear) one organisation's custom subject/message for one template
 * type. An empty subject and message deletes the row rather than storing an
 * empty override, so the hardcoded default wording comes back automatically.
 */
async function upsertDispatchTemplate(organizationId, templateType, { subject, message } = {}, updatedBy) {
  if (!pool.hasStorage() || !organizationId) return null;
  if (!DISPATCH_TEMPLATE_TYPES.includes(templateType)) {
    throw new Error(`Unknown vendor dispatch template type: ${templateType}`);
  }

  const cleanSubject = text(subject);
  const cleanMessage = text(message);

  if (cleanSubject === '' && cleanMessage === '') {
    await pool.query(
      `delete from vendor_dispatch_templates where organization_id = $1 and template_type = $2`,
      [organizationId, templateType],
      { d1: true }
    );
    queryCache.invalidate('vendor_dispatch_templates');
    return null;
  }

  const uuid = crypto.randomUUID();
  await pool.query(
    `insert into vendor_dispatch_templates (uuid, organization_id, template_type, subject, message, updated_by, created_ts, updated_ts)
     values ($1, $2, $3, $4, $5, $6, now(), now())
     on conflict (organization_id, template_type) do update
       set subject = excluded.subject,
           message = excluded.message,
           updated_by = excluded.updated_by,
           updated_ts = now()`,
    [uuid, organizationId, templateType, cleanSubject || null, cleanMessage || null, updatedBy || null],
    {
      d1: true,
      d1Text: `insert into vendor_dispatch_templates (uuid, organization_id, template_type, subject, message, updated_by, created_ts, updated_ts)
     values ($1, $2, $3, $4, $5, $6, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
     on conflict (organization_id, template_type) do update
       set subject = excluded.subject,
           message = excluded.message,
           updated_by = excluded.updated_by,
           updated_ts = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    }
  );
  queryCache.invalidate('vendor_dispatch_templates');
  return { subject: cleanSubject || null, message: cleanMessage || null };
}

module.exports = {
  text,
  preferred,
  normalizeTurnover,
  normalizeCategories,
  mapRowToProfile,
  loadCategories,
  findProfileByUserId,
  findProfileByIdentifier,
  buildProfileUpdate,
  replaceCategories,
  updateProfile,
  findCategoryTaxonomy,
  PROFILE_COLUMN_MAP,
  PROFILE_SELECT,
  getDispatchTemplates,
  upsertDispatchTemplate,
  resetProfileFallbackCache,
};
