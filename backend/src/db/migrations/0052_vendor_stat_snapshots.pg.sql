-- 0052_vendor_stat_snapshots.pg.sql
--
-- PostgreSQL counterpart of 0052_vendor_stat_snapshots.d1.sql. The snapshots are built only on
-- Cloudflare D1; the table exists here so both schemas stay identical.
CREATE TABLE IF NOT EXISTS vendor_stat_snapshots (
  snapshot_key TEXT PRIMARY KEY,
  cutoff_date TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
