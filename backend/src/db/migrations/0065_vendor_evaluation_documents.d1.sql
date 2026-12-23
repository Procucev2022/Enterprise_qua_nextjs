-- 0064_vendor_evaluation_documents.d1.sql
--
-- Forward migration (leaves 0063 intact).
-- Stores resolvable object-storage references for actual uploaded evaluation
-- documents so Admin and Category Manager (and the owning Vendor) can view
-- and download original evidence files securely.

CREATE TABLE IF NOT EXISTS vendor_evaluation_documents (
  doc_id TEXT PRIMARY KEY,
  run_id TEXT,
  evaluation_id TEXT,
  vendor_id TEXT,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_key TEXT,
  storage_provider TEXT NOT NULL DEFAULT 'unavailable',
  uploaded_by TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_eval_docs_eval_id ON vendor_evaluation_documents (evaluation_id);
CREATE INDEX IF NOT EXISTS idx_eval_docs_run_id ON vendor_evaluation_documents (run_id);
CREATE INDEX IF NOT EXISTS idx_eval_docs_vendor_id ON vendor_evaluation_documents (vendor_id);
