-- 0059_buyer_dashboard_display_indexes.d1.sql
-- Composite indexes for fast buyer-scoped dashboard Overview, Suppliers, and RFQ display queries.

CREATE INDEX IF NOT EXISTS idx_rfqs_buyer_account_created
  ON rfqs (json_extract(raw, '$.buyerAccountId'), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rfqs_buyer_id_created
  ON rfqs (json_extract(raw, '$.buyerId'), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rfqs_buyer_account_status_cat_created
  ON rfqs (json_extract(raw, '$.buyerAccountId'), status, category, created_at DESC);
