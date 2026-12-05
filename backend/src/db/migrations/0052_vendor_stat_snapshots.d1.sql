-- 0052_vendor_stat_snapshots.d1.sql
--
-- Daily snapshots of whole-table vendor aggregates (see db/vendorStatSnapshotQueries.js).
-- The supplier KPI cards, the vendor growth chart and a buyer's category total in the vendor
-- directory each read every vendor row per request. The 30 0 * * * cron now stores those counts
-- for the vendors created before cutoff_date (UTC), and a request adds only the vendors created
-- since then. payload is JSON; one row per snapshot_key.
CREATE TABLE IF NOT EXISTS vendor_stat_snapshots (
  snapshot_key TEXT PRIMARY KEY,
  cutoff_date TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
