-- 0064_vendor_evaluation_documents.pg.sql
--
-- PostgreSQL counterpart of 0064_vendor_evaluation_documents.d1.sql.

CREATE TABLE IF NOT EXISTS vendor_evaluation_documents (
  doc_id VARCHAR(128) PRIMARY KEY,
  run_id VARCHAR(128),
  evaluation_id VARCHAR(128),
  vendor_id VARCHAR(128),
  filename TEXT NOT NULL,
  mime_type VARCHAR(128) NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  storage_key TEXT,
  storage_provider VARCHAR(32) NOT NULL DEFAULT 'unavailable',
  uploaded_by VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_eval_docs_eval_id ON vendor_evaluation_documents (evaluation_id);
CREATE INDEX IF NOT EXISTS idx_eval_docs_run_id ON vendor_evaluation_documents (run_id);
CREATE INDEX IF NOT EXISTS idx_eval_docs_vendor_id ON vendor_evaluation_documents (vendor_id);
