-- 0056_d1_pass2_index_and_query_optimization.d1.sql
--
-- Pass-2 D1 index optimization derived from live Cloudflare Workers logs and schema audit:
--   1. Add three partial expression indexes on buyer_accounts so resolveBuyerAccount and
--      getAssociatedBuyersForVendorFromDB search by userId, organizationId, and lower(organizationName)
--      without scanning all ~1,931 buyer_accounts rows.
--   2. Drop 8 strictly redundant or unused indexes whose queries are already served by
--      case-insensitive / composite indexes, reducing D1 write amplification (especially on the
--      633k-row vendors table, saving 3 written index rows per vendor write).

-- ── 1. Partial buyer_accounts identity/company lookup indexes ──────────────────
CREATE INDEX IF NOT EXISTS idx_buyer_accounts_raw_user_id
  ON buyer_accounts (json_extract(raw, '$.userId'))
  WHERE json_extract(raw, '$.userId') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_buyer_accounts_raw_org_id
  ON buyer_accounts (json_extract(raw, '$.organizationId'))
  WHERE json_extract(raw, '$.organizationId') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_buyer_accounts_raw_org_name_lower
  ON buyer_accounts (lower(json_extract(raw, '$.organizationName')))
  WHERE json_extract(raw, '$.organizationName') IS NOT NULL;

-- ── 2. Drop strictly redundant/unused indexes ────────────────────────────────
-- buyer_accounts: all runtime email queries use lower(corporate_email) (idx_buyer_accounts_corporate_email_lower).
DROP INDEX IF EXISTS idx_buyer_accounts_corporate_email;
DROP INDEX IF EXISTS idx_buyer_accounts_corp_email_nocase;

-- vendors (633k rows):
--   idx_vendors_corporate_email is superseded by idx_vendors_corp_email_nocase (COLLATE NOCASE).
--   idx_vendors_major_category is superseded by idx_vendors_major_category_created_at (major_category COLLATE NOCASE, created_at DESC).
--   idx_vendors_status is unused (status predicates evaluate upper(COALESCE(status, ...)) or partial indexes).
DROP INDEX IF EXISTS idx_vendors_corporate_email;
DROP INDEX IF EXISTS idx_vendors_major_category;
DROP INDEX IF EXISTS idx_vendors_status;

-- vendor_upload_history: all queries filter lower(owner_key) and lower(buyer_id) (*_lower indexes).
DROP INDEX IF EXISTS idx_vendor_upload_history_buyer;
DROP INDEX IF EXISTS idx_vendor_upload_history_owner;

-- vendor_directory_sessions: all email queries filter LOWER(email) (idx_vdir_sessions_email_lower_login).
DROP INDEX IF EXISTS idx_vdir_sessions_email;
