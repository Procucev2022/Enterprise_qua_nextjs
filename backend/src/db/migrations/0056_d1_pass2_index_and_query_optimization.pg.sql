-- 0056_d1_pass2_index_and_query_optimization.pg.sql
--
-- PostgreSQL parity with 0056_d1_pass2_index_and_query_optimization.d1.sql.

-- ── 1. Partial buyer_accounts identity/company lookup indexes ──────────────────
CREATE INDEX IF NOT EXISTS idx_buyer_accounts_raw_user_id
  ON buyer_accounts ((raw->>'userId'))
  WHERE (raw->>'userId') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_buyer_accounts_raw_org_id
  ON buyer_accounts ((raw->>'organizationId'))
  WHERE (raw->>'organizationId') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_buyer_accounts_raw_org_name_lower
  ON buyer_accounts (lower(raw->>'organizationName'))
  WHERE (raw->>'organizationName') IS NOT NULL;

-- ── 2. Drop strictly redundant/unused indexes ────────────────────────────────
DROP INDEX IF EXISTS idx_buyer_accounts_corporate_email;
DROP INDEX IF EXISTS idx_buyer_accounts_corp_email_nocase;

DROP INDEX IF EXISTS idx_vendors_corporate_email;
DROP INDEX IF EXISTS idx_vendors_major_category;
DROP INDEX IF EXISTS idx_vendors_status;

DROP INDEX IF EXISTS idx_vendor_upload_history_buyer;
DROP INDEX IF EXISTS idx_vendor_upload_history_owner;

DROP INDEX IF EXISTS idx_vdir_sessions_email;
