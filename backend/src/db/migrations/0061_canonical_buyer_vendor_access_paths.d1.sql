-- 0061_canonical_buyer_vendor_access_paths.d1.sql
-- Composite indexes on existing tables for sub-5s buyer dashboard & vendor directory queries.

CREATE INDEX IF NOT EXISTS idx_vendor_master_records_org_session
  ON vendor_master_records (organization_id, session_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_rfqs_buyer_id_status_cat_created
  ON rfqs (json_extract(raw, '$.buyerId'), status, category, created_at DESC);
