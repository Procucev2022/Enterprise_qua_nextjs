-- 0067_vendor_evaluation_criterion_reviews.d1.sql
--
-- Forward migration (leaves 0064, 0065, and 0066 untouched).
-- Stores per-criterion vendor remarks review decisions, manual score overrides,
-- and an immutable review audit trail for Admin / Category Manager approvals,
-- rejections, and score updates without mutating AI evidence citations.

CREATE TABLE IF NOT EXISTS vendor_evaluation_criterion_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evaluation_id TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  vendor_remarks TEXT,
  remark_status TEXT NOT NULL DEFAULT 'NONE',
  reviewer_note TEXT,
  original_ai_raw_score REAL,
  original_ai_weighted_score REAL,
  manual_override_raw_score REAL,
  manual_override_weighted_score REAL,
  reviewed_by_user_id TEXT,
  reviewed_by_role TEXT,
  reviewed_by_name TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (evaluation_id, ref_id)
);

CREATE INDEX IF NOT EXISTS idx_eval_criterion_reviews_eval_id
  ON vendor_evaluation_criterion_reviews (evaluation_id);

CREATE TABLE IF NOT EXISTS vendor_evaluation_criterion_review_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  evaluation_id TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  action TEXT NOT NULL,
  previous_raw_score REAL,
  new_raw_score REAL,
  previous_overall_score REAL,
  new_overall_score REAL,
  vendor_remarks TEXT,
  reviewer_note TEXT,
  reviewed_by_user_id TEXT,
  reviewed_by_role TEXT,
  reviewed_by_name TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_eval_criterion_review_audit_eval_ref
  ON vendor_evaluation_criterion_review_audit (evaluation_id, ref_id, created_at DESC);
