-- 0055_vendor_search_text.pg.sql
--
-- PostgreSQL counterpart of 0055_vendor_search_text.d1.sql. The search text is built and read
-- only on Cloudflare D1; the PostgreSQL directory search uses its trigram indexes on vendors. The
-- tables exist here so both schemas stay identical, and no triggers fill them.
CREATE TABLE IF NOT EXISTS vendor_search_text (
  created_at TIMESTAMPTZ NOT NULL,
  vendor_id VARCHAR(64) NOT NULL,
  search_text TEXT NOT NULL,
  PRIMARY KEY (created_at, vendor_id)
);

CREATE INDEX IF NOT EXISTS idx_vendor_search_text_vendor ON vendor_search_text (vendor_id);

CREATE TABLE IF NOT EXISTS vendor_search_text_backfill (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  last_vendor_rowid BIGINT NOT NULL DEFAULT 0,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO vendor_search_text_backfill (id, last_vendor_rowid) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;
