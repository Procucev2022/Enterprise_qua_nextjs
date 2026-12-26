// ==============================================================================
// VENDOR KPI SQL (Cloudflare D1 & PostgreSQL)
// ==============================================================================
// Predicates shared by the live vendor KPI queries (directoryKPIQueries.js, the category manager
// dashboard) and the daily vendor stat snapshot (vendorStatSnapshotQueries.js), so every path counts
// vendors with exactly the same conditions.
// ==============================================================================

// A paid vendor subscription. Migration 0044's partial index idx_vendors_paid_subscriptions_created_at
// repeats the D1 text term for term; change both together.
const PAID_VENDOR_SQL_PG = `((raw->>'subscriptionPlan' IS NOT NULL AND lower(raw->>'subscriptionPlan') NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (raw->>'subscribedPlan' IS NOT NULL AND lower(raw->>'subscribedPlan') NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (raw->>'plan' IS NOT NULL AND lower(raw->>'plan') NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR raw->>'isSubscribed' = 'true')`;
const PAID_VENDOR_SQL_D1 = `((json_extract(raw, '$.subscriptionPlan') IS NOT NULL AND lower(json_extract(raw, '$.subscriptionPlan')) NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (json_extract(raw, '$.subscribedPlan') IS NOT NULL AND lower(json_extract(raw, '$.subscribedPlan')) NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (json_extract(raw, '$.plan') IS NOT NULL AND lower(json_extract(raw, '$.plan')) NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR json_extract(raw, '$.isSubscribed') = 1 OR json_extract(raw, '$.isSubscribed') = 'true')`;

const BUYER_UPLOADED_SQL_PG = "(raw->>'source' = 'buyer_uploaded' OR raw->>'buyerId' IS NOT NULL OR raw->>'buyerAccountId' IS NOT NULL)";
// Strict complement of buyer-uploaded so networkSuppliers + buyerUploaded === totalSuppliers without overlap.
const NETWORK_SUPPLIER_SQL_PG = `NOT (${BUYER_UPLOADED_SQL_PG})`;
const BUYER_UPLOADED_SQL_D1 = "json_extract(raw, '$.source') = 'buyer_uploaded' OR json_extract(raw, '$.buyerId') IS NOT NULL OR json_extract(raw, '$.buyerAccountId') IS NOT NULL";
const NETWORK_SUPPLIER_SQL_D1 = `NOT (${BUYER_UPLOADED_SQL_D1})`;
const VERIFIED_ACTIVE_SQL_D1 = "status IN ('ACTIVE_VERIFIED', 'VERIFIED', 'ACTIVE') OR json_extract(raw, '$.status') LIKE '%ACTIVE%' OR json_extract(raw, '$.status') LIKE '%VERIFIED%'";

// The supplier KPI counts as SELECT columns over whichever vendor rows the caller's WHERE selects.
const SELLER_KPI_COLUMNS_D1 = [
  'CAST(COUNT(*) AS INTEGER) AS total_suppliers',
  `CAST(COUNT(CASE WHEN ${PAID_VENDOR_SQL_D1} THEN 1 END) AS INTEGER) AS subscription_vendors`,
  `CAST(COUNT(CASE WHEN ${NETWORK_SUPPLIER_SQL_D1} THEN 1 END) AS INTEGER) AS network_suppliers`,
  `CAST(COUNT(CASE WHEN ${BUYER_UPLOADED_SQL_D1} THEN 1 END) AS INTEGER) AS buyer_uploaded`,
  `CAST(COUNT(CASE WHEN ${VERIFIED_ACTIVE_SQL_D1} THEN 1 END) AS INTEGER) AS verified_active`,
].join(',\n      ');

function buildEffectiveBuyerModeSql(dialect, alias = 'b') {
  const isD1 = dialect === 'd1';
  const jt = (field) => (isD1 ? `json_extract(${alias}.raw, '$.${field}')` : `${alias}.raw->>'${field}'`);
  const clean = (field) => `nullif(trim(coalesce(${jt(field)}, '')), '')`;
  const lowerClean = (field) => `lower(coalesce(${clean(field)}, ''))`;
  const normModeExpr = (field, fallback) => {
    const lc = lowerClean(field);
    return `(CASE
      WHEN ${lc} IN ('mode_3', 'v3', 'version_3', 'unlimited') THEN 'mode_3'
      WHEN ${lc} IN ('mode_2', 'v2', 'version_2') THEN 'mode_2'
      WHEN ${lc} IN ('mode_1', 'v1', 'version_1') THEN 'mode_1'
      WHEN ${lc} IN ('mode_0', 'v0', 'version_0') THEN 'mode_0'
      ELSE ${fallback}
    END)`;
  };

  const trueUnlimitedCond = isD1
    ? `(${jt('unlimitedRfqAccess')} IN (1, 'true') OR ${jt('unlimitedAccess')} IN (1, 'true') OR ${jt('isUnlimited')} IN (1, 'true') OR ${lowerClean('subscriptionPlan')} = 'unlimited')`
    : `(${lowerClean('unlimitedRfqAccess')} IN ('true', '1') OR ${lowerClean('unlimitedAccess')} IN ('true', '1') OR ${lowerClean('isUnlimited')} IN ('true', '1') OR ${lowerClean('subscriptionPlan')} = 'unlimited')`;

  const trialFlagCond = isD1
    ? `(${jt('trialActive')} IN (1, 'true'))`
    : `(${lowerClean('trialActive')} IN ('true', '1'))`;

  const trialStartOk = isD1
    ? `(${clean('trialStartDate')} IS NULL OR (CASE WHEN length(trim(${jt('trialStartDate')})) = 10 THEN trim(${jt('trialStartDate')}) <= date('now', '+5 hours', '+30 minutes') ELSE datetime(substr(replace(trim(${jt('trialStartDate')}), 'T', ' '), 1, 19)) <= datetime('now') END))`
    : `(${clean('trialStartDate')} IS NULL OR (CASE WHEN length(trim(${jt('trialStartDate')})) = 10 THEN trim(${jt('trialStartDate')}) <= to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM-DD') WHEN trim(${jt('trialStartDate')}) ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (${jt('trialStartDate')})::timestamptz <= now() ELSE false END))`;

  const trialEndOk = isD1
    ? `(${clean('trialEndDate')} IS NOT NULL AND (CASE WHEN length(trim(${jt('trialEndDate')})) = 10 THEN trim(${jt('trialEndDate')}) >= date('now', '+5 hours', '+30 minutes') ELSE datetime(substr(replace(trim(${jt('trialEndDate')}), 'T', ' '), 1, 19)) > datetime('now') END))`
    : `(${clean('trialEndDate')} IS NOT NULL AND (CASE WHEN length(trim(${jt('trialEndDate')})) = 10 THEN trim(${jt('trialEndDate')}) >= to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM-DD') WHEN trim(${jt('trialEndDate')}) ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (${jt('trialEndDate')})::timestamptz > now() ELSE false END))`;

  const activeTrialCond = `(${trialFlagCond} AND ${trialStartOk} AND ${trialEndOk})`;

  const notExpiredCond = isD1
    ? `(${lowerClean('subscriptionStatus')} NOT IN ('expired', 'inactive') AND (${clean('subscriptionExpiry')} IS NULL OR datetime(substr(replace(trim(${jt('subscriptionExpiry')}), 'T', ' '), 1, 19)) >= datetime('now')) AND (${clean('expiresAt')} IS NULL OR datetime(substr(replace(trim(${jt('expiresAt')}), 'T', ' '), 1, 19)) >= datetime('now')))`
    : `(${lowerClean('subscriptionStatus')} NOT IN ('expired', 'inactive') AND (${clean('subscriptionExpiry')} IS NULL OR NOT (trim(${jt('subscriptionExpiry')}) ~ '^\\d{4}-\\d{2}-\\d{2}') OR (${jt('subscriptionExpiry')})::timestamptz >= now()) AND (${clean('expiresAt')} IS NULL OR NOT (trim(${jt('expiresAt')}) ~ '^\\d{4}-\\d{2}-\\d{2}') OR (${jt('expiresAt')})::timestamptz >= now()))`;

  const planExpr = lowerClean('subscriptionPlan');
  const trialModeExpr = `(CASE WHEN ${clean('trialMode')} IS NOT NULL THEN ${normModeExpr('trialMode', "'mode_3'")} WHEN ${clean('trialTier')} IS NOT NULL THEN ${normModeExpr('trialTier', "'mode_3'")} ELSE 'mode_3' END)`;

  return `(CASE
    WHEN ${alias}.raw IS NULL THEN 'mode_0'
    WHEN ${trueUnlimitedCond} THEN ${normModeExpr('sourcingMode', "'mode_3'")}
    WHEN ${activeTrialCond} THEN ${trialModeExpr}
    WHEN ${notExpiredCond} AND ${planExpr} IN ('version_3', 'v3', 'mode_3', 'unlimited') THEN 'mode_3'
    WHEN ${notExpiredCond} AND ${planExpr} IN ('version_2', 'v2', 'mode_2') THEN 'mode_2'
    WHEN ${notExpiredCond} AND ${planExpr} IN ('version_1', 'v1', 'mode_1') THEN 'mode_1'
    ELSE 'mode_0'
  END)`;
}

module.exports = {
  PAID_VENDOR_SQL_PG,
  PAID_VENDOR_SQL_D1,
  BUYER_UPLOADED_SQL_PG,
  NETWORK_SUPPLIER_SQL_PG,
  NETWORK_SUPPLIER_SQL_D1,
  BUYER_UPLOADED_SQL_D1,
  VERIFIED_ACTIVE_SQL_D1,
  SELLER_KPI_COLUMNS_D1,
  buildEffectiveBuyerModeSql,
};