-- 0066_buyer_vendor_evaluation_usage.pg.sql
--
-- PostgreSQL counterpart of 0066_buyer_vendor_evaluation_usage.d1.sql.

CREATE TABLE IF NOT EXISTS buyer_vendor_evaluation_usage (
  id VARCHAR(128) PRIMARY KEY,
  buyer_scope_id VARCHAR(128) NOT NULL,
  vendor_id VARCHAR(128) NOT NULL,
  period_key VARCHAR(64) NOT NULL,
  effective_mode VARCHAR(32) NOT NULL,
  action_type VARCHAR(32) NOT NULL DEFAULT 'request_evaluation',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_buyer_eval_usage_scope_vendor_period UNIQUE (buyer_scope_id, vendor_id, period_key)
);

CREATE INDEX IF NOT EXISTS idx_buyer_eval_usage_scope_period
  ON buyer_vendor_evaluation_usage (buyer_scope_id, period_key);

CREATE INDEX IF NOT EXISTS idx_buyer_eval_usage_vendor
  ON buyer_vendor_evaluation_usage (vendor_id);
