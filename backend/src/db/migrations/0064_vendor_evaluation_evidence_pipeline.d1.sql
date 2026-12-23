-- 0063_vendor_evaluation_evidence_pipeline.d1.sql
--
-- Versioned, immutable vendor evaluation evidence pipeline tables for Cloudflare D1 (SQLite):
--   1. vendor_evaluation_runs       - Immutable AI run metadata & summary metrics
--   2. vendor_evaluation_evidence   - Immutable per-criterion AI citations & scores
--   3. vendor_evaluation_overrides  - Separate human reviewer override log (never overwrites AI rows)
--   4. vendor_extracted_facts       - Reusable vendor facts across future rubrics & RFQs

CREATE TABLE IF NOT EXISTS vendor_evaluation_runs (
  run_id TEXT PRIMARY KEY,
  evaluation_id TEXT,
  vendor_id TEXT,
  rubric_version TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model_id TEXT NOT NULL,
  threshold_config_version TEXT NOT NULL,
  identity_status TEXT NOT NULL,
  identity_details_json TEXT,
  verified_overall_score REAL NOT NULL DEFAULT 0,
  indicator_score_found_only REAL,
  evidence_coverage_pct REAL NOT NULL DEFAULT 0,
  status TEXT,
  contradiction_count INTEGER NOT NULL DEFAULT 0,
  conflict_count INTEGER NOT NULL DEFAULT 0,
  security_flags_json TEXT,
  manual_review_required INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_eval_runs_evaluation_id ON vendor_evaluation_runs (evaluation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_runs_vendor_id ON vendor_evaluation_runs (vendor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS vendor_evaluation_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  module TEXT NOT NULL,
  raw_score INTEGER,
  weighted_score REAL NOT NULL DEFAULT 0,
  selected_option TEXT,
  extracted_value TEXT,
  match_status TEXT NOT NULL,
  confidence TEXT NOT NULL,
  doc_authority TEXT,
  document_id TEXT,
  filename TEXT,
  unit_type TEXT,
  unit_ref TEXT,
  evidence_quote TEXT,
  quote_verified INTEGER NOT NULL DEFAULT 0,
  expiry_date TEXT,
  conflict_notes TEXT,
  reasoning TEXT,
  self_claimed_score INTEGER,
  is_contradiction INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (run_id, ref_id)
);

CREATE TABLE IF NOT EXISTS vendor_evaluation_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  evaluation_id TEXT,
  ref_id TEXT NOT NULL,
  overridden_score INTEGER NOT NULL,
  overridden_by TEXT NOT NULL,
  override_reason TEXT NOT NULL,
  overridden_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_eval_overrides_run_ref ON vendor_evaluation_overrides (run_id, ref_id, overridden_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_overrides_evaluation_id ON vendor_evaluation_overrides (evaluation_id);

CREATE TABLE IF NOT EXISTS vendor_extracted_facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vendor_id TEXT NOT NULL,
  fact_key TEXT NOT NULL,
  value_normalized TEXT,
  unit TEXT,
  cert_number TEXT,
  issuer TEXT,
  expiry_date TEXT,
  doc_authority TEXT NOT NULL,
  source_document_id TEXT,
  filename TEXT,
  unit_ref TEXT,
  evidence_quote TEXT,
  run_id TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_vendor_extracted_facts_vendor ON vendor_extracted_facts (vendor_id, fact_key);
CREATE INDEX IF NOT EXISTS idx_vendor_extracted_facts_run ON vendor_extracted_facts (run_id);
