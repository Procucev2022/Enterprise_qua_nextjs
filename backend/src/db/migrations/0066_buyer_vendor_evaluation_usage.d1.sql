-- 0066_buyer_vendor_evaluation_usage.d1.sql
--
-- Forward migration (leaves 0065 intact).
-- Tracks unique vendor evaluations per buyer organization and billing/monthly period
-- so monthly evaluation quotas (Mode 1: 10, Mode 2: 25, Mode 3: 50) are enforced atomically.

CREATE TABLE IF NOT EXISTS buyer_vendor_evaluation_usage (
  id TEXT PRIMARY KEY,
  buyer_scope_id TEXT NOT NULL,
  vendor_id TEXT NOT NULL,
  period_key TEXT NOT NULL,
  effective_mode TEXT NOT NULL,
  action_type TEXT NOT NULL DEFAULT 'request_evaluation',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_buyer_eval_usage_scope_vendor_period UNIQUE (buyer_scope_id, vendor_id, period_key)
);

CREATE INDEX IF NOT EXISTS idx_buyer_eval_usage_scope_period
  ON buyer_vendor_evaluation_usage (buyer_scope_id, period_key);

CREATE INDEX IF NOT EXISTS idx_buyer_eval_usage_vendor
  ON buyer_vendor_evaluation_usage (vendor_id);
