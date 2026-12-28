-- 0067_vendor_evaluation_criterion_reviews.pg.sql
--
-- PostgreSQL counterpart of 0067_vendor_evaluation_criterion_reviews.d1.sql.
-- Forward migration (leaves 0064, 0065, and 0066 untouched).
-- Stores per-criterion vendor remarks review decisions, manual score overrides,
-- and an immutable review audit trail for Admin / Category Manager workflows.

CREATE TABLE IF NOT EXISTS vendor_evaluation_criterion_reviews (
  id BIGSERIAL PRIMARY KEY,
  evaluation_id VARCHAR(128) NOT NULL,
  ref_id VARCHAR(32) NOT NULL,
  vendor_remarks TEXT,
  remark_status VARCHAR(32) NOT NULL DEFAULT 'NONE',
  reviewer_note TEXT,
  original_ai_raw_score DOUBLE PRECISION,
  original_ai_weighted_score DOUBLE PRECISION,
  manual_override_raw_score DOUBLE PRECISION,
  manual_override_weighted_score DOUBLE PRECISION,
  reviewed_by_user_id VARCHAR(128),
  reviewed_by_role VARCHAR(32),
  reviewed_by_name VARCHAR(255),
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (evaluation_id, ref_id)
);

CREATE INDEX IF NOT EXISTS idx_eval_criterion_reviews_eval_id
  ON vendor_evaluation_criterion_reviews (evaluation_id);

CREATE TABLE IF NOT EXISTS vendor_evaluation_criterion_review_audit (
  id BIGSERIAL PRIMARY KEY,
  evaluation_id VARCHAR(128) NOT NULL,
  ref_id VARCHAR(32) NOT NULL,
  action VARCHAR(32) NOT NULL,
  previous_raw_score DOUBLE PRECISION,
  new_raw_score DOUBLE PRECISION,
  previous_overall_score DOUBLE PRECISION,
  new_overall_score DOUBLE PRECISION,
  vendor_remarks TEXT,
  reviewer_note TEXT,
  reviewed_by_user_id VARCHAR(128),
  reviewed_by_role VARCHAR(32),
  reviewed_by_name VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_eval_criterion_review_audit_eval_ref
  ON vendor_evaluation_criterion_review_audit (evaluation_id, ref_id, created_at DESC);
