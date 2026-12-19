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

module.exports = {
  PAID_VENDOR_SQL_PG,
  PAID_VENDOR_SQL_D1,
  BUYER_UPLOADED_SQL_PG,
  NETWORK_SUPPLIER_SQL_PG,
  NETWORK_SUPPLIER_SQL_D1,
  BUYER_UPLOADED_SQL_D1,
  VERIFIED_ACTIVE_SQL_D1,
  SELLER_KPI_COLUMNS_D1,
};