-- 0063_vendor_evaluation_evidence_pipeline.pg.sql
--
-- PostgreSQL counterpart of 0063_vendor_evaluation_evidence_pipeline.d1.sql.
-- Versioned, immutable vendor evaluation evidence pipeline tables.

CREATE TABLE IF NOT EXISTS vendor_evaluation_runs (
  run_id VARCHAR(128) PRIMARY KEY,
  evaluation_id VARCHAR(128),
  vendor_id VARCHAR(128),
  rubric_version VARCHAR(32) NOT NULL,
  prompt_version VARCHAR(32) NOT NULL,
  model_id VARCHAR(128) NOT NULL,
  threshold_config_version VARCHAR(32) NOT NULL,
  identity_status VARCHAR(32) NOT NULL,
  identity_details_json JSONB,
  verified_overall_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  indicator_score_found_only DOUBLE PRECISION,
  evidence_coverage_pct DOUBLE PRECISION NOT NULL DEFAULT 0,
  status VARCHAR(128),
  contradiction_count INTEGER NOT NULL DEFAULT 0,
  conflict_count INTEGER NOT NULL DEFAULT 0,
  security_flags_json JSONB,
  manual_review_required BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_eval_runs_evaluation_id ON vendor_evaluation_runs (evaluation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_runs_vendor_id ON vendor_evaluation_runs (vendor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS vendor_evaluation_evidence (
  id BIGSERIAL PRIMARY KEY,
  run_id VARCHAR(128) NOT NULL,
  ref_id VARCHAR(32) NOT NULL,
  module VARCHAR(16) NOT NULL,
  raw_score INTEGER,
  weighted_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  selected_option TEXT,
  extracted_value TEXT,
  match_status VARCHAR(64) NOT NULL,
  confidence VARCHAR(16) NOT NULL,
  doc_authority VARCHAR(64),
  document_id VARCHAR(128),
  filename TEXT,
  unit_type VARCHAR(32),
  unit_ref VARCHAR(64),
  evidence_quote TEXT,
  quote_verified BOOLEAN NOT NULL DEFAULT FALSE,
  expiry_date VARCHAR(16),
  conflict_notes TEXT,
  reasoning TEXT,
  self_claimed_score INTEGER,
  is_contradiction BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, ref_id)
);

CREATE TABLE IF NOT EXISTS vendor_evaluation_overrides (
  id BIGSERIAL PRIMARY KEY,
  run_id VARCHAR(128) NOT NULL,
  evaluation_id VARCHAR(128),
  ref_id VARCHAR(32) NOT NULL,
  overridden_score INTEGER NOT NULL,
  overridden_by VARCHAR(255) NOT NULL,
  override_reason TEXT NOT NULL,
  overridden_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_eval_overrides_run_ref ON vendor_evaluation_overrides (run_id, ref_id, overridden_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_overrides_evaluation_id ON vendor_evaluation_overrides (evaluation_id);

CREATE TABLE IF NOT EXISTS vendor_extracted_facts (
  id BIGSERIAL PRIMARY KEY,
  vendor_id VARCHAR(128) NOT NULL,
  fact_key VARCHAR(128) NOT NULL,
  value_normalized TEXT,
  unit VARCHAR(64),
  cert_number VARCHAR(128),
  issuer TEXT,
  expiry_date VARCHAR(16),
  doc_authority VARCHAR(64) NOT NULL,
  source_document_id VARCHAR(128),
  filename TEXT,
  unit_ref VARCHAR(64),
  evidence_quote TEXT,
  run_id VARCHAR(128) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vendor_extracted_facts_vendor ON vendor_extracted_facts (vendor_id, fact_key);
CREATE INDEX IF NOT EXISTS idx_vendor_extracted_facts_run ON vendor_extracted_facts (run_id);
