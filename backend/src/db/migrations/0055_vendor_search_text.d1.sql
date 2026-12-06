-- 0055_vendor_search_text.d1.sql
--
-- A narrow, trigger-maintained copy of the vendor fields that the D1 vendor directory search
-- compares (db/vendorSearchTextQueries.js). That search tested every vendor's raw JSON with LIKE: a
-- term that matched few vendors read all ~634k vendor rows (~1 KB of JSON each) and ran for about
-- 2.3 s on the test environment. vendor_search_text holds one lower-cased string per vendor (about
-- 50 to 80 bytes), ordered newest first, and the search reads a vendor row only for a candidate.
--
-- This migration reads no vendor rows. It creates two empty tables and three triggers, so it runs in
-- milliseconds however many vendors exist. The earlier FTS5 index (migration 0001) rebuilt itself
-- over every vendor in one statement, hit D1's CPU limit and left a corrupt virtual table
-- (dropped by 0030). Here the vendors that already exist are copied by the 10-minute cron in rowid
-- batches (backfillVendorSearchText), and the search keeps reading raw JSON until that copy is
-- complete. No virtual table is involved.
--
-- The search text expression must match vendorSearchTextSql in db/vendorSearchTextQueries.js; a
-- test compares them. raw is always JSON: the json_extract expression indexes on vendors already
-- reject a write that is not. The triggers skip a vendor without an id. The update trigger writes
-- only when a searched field, the id or created_at changed, so a credit or status update adds no
-- write.
--
-- The triggers are created before vendor_search_text_backfill: the backfill needs that table, so a
-- database where the backfill can run always has the triggers.
--
-- Recovery: to switch this off, drop the triggers before the tables, in one migration:
--   DROP TRIGGER IF EXISTS vendors_search_text_insert;
--   DROP TRIGGER IF EXISTS vendors_search_text_update;
--   DROP TRIGGER IF EXISTS vendors_search_text_delete;
--   DROP TABLE IF EXISTS vendor_search_text_backfill;
--   DROP TABLE IF EXISTS vendor_search_text;
-- Without the state table the directory search reads raw JSON again and the cron copy stops.
-- Dropping vendor_search_text while a trigger still exists would make every vendor write fail.

CREATE TABLE IF NOT EXISTS vendor_search_text (
  created_at TEXT NOT NULL,
  vendor_id TEXT NOT NULL,
  search_text TEXT NOT NULL,
  PRIMARY KEY (created_at, vendor_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_vendor_search_text_vendor ON vendor_search_text (vendor_id);

CREATE TRIGGER IF NOT EXISTS vendors_search_text_insert
AFTER INSERT ON vendors
WHEN NEW.id IS NOT NULL
BEGIN
  DELETE FROM vendor_search_text WHERE vendor_id = NEW.id;
  INSERT INTO vendor_search_text (created_at, vendor_id, search_text)
  VALUES (NEW.created_at, NEW.id, lower(
    coalesce(NEW.major_category, json_extract(NEW.raw, '$.majorCategory'), json_extract(NEW.raw, '$.category'), '') || char(31) ||
    coalesce(nullif(json_extract(NEW.raw, '$.majorCategory'), NEW.major_category), '') || char(31) ||
    coalesce(NEW.email, '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.name'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.minorCategories'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.contactPerson'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.contact'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.location'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.city'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.deliveryLocation'), '')
  ));
END;

CREATE TRIGGER IF NOT EXISTS vendors_search_text_update
AFTER UPDATE OF id, email, major_category, created_at, raw ON vendors
WHEN NEW.id IS NOT NULL AND (
  NEW.id IS NOT OLD.id
  OR NEW.created_at IS NOT OLD.created_at
  OR lower(
    coalesce(NEW.major_category, json_extract(NEW.raw, '$.majorCategory'), json_extract(NEW.raw, '$.category'), '') || char(31) ||
    coalesce(nullif(json_extract(NEW.raw, '$.majorCategory'), NEW.major_category), '') || char(31) ||
    coalesce(NEW.email, '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.name'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.minorCategories'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.contactPerson'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.contact'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.location'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.city'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.deliveryLocation'), '')
  ) IS NOT lower(
    coalesce(OLD.major_category, json_extract(OLD.raw, '$.majorCategory'), json_extract(OLD.raw, '$.category'), '') || char(31) ||
    coalesce(nullif(json_extract(OLD.raw, '$.majorCategory'), OLD.major_category), '') || char(31) ||
    coalesce(OLD.email, '') || char(31) ||
    coalesce(json_extract(OLD.raw, '$.name'), '') || char(31) ||
    coalesce(json_extract(OLD.raw, '$.minorCategories'), '') || char(31) ||
    coalesce(json_extract(OLD.raw, '$.contactPerson'), '') || char(31) ||
    coalesce(json_extract(OLD.raw, '$.contact'), '') || char(31) ||
    coalesce(json_extract(OLD.raw, '$.location'), '') || char(31) ||
    coalesce(json_extract(OLD.raw, '$.city'), '') || char(31) ||
    coalesce(json_extract(OLD.raw, '$.deliveryLocation'), '')
  )
)
BEGIN
  DELETE FROM vendor_search_text WHERE vendor_id IN (OLD.id, NEW.id);
  INSERT INTO vendor_search_text (created_at, vendor_id, search_text)
  VALUES (NEW.created_at, NEW.id, lower(
    coalesce(NEW.major_category, json_extract(NEW.raw, '$.majorCategory'), json_extract(NEW.raw, '$.category'), '') || char(31) ||
    coalesce(nullif(json_extract(NEW.raw, '$.majorCategory'), NEW.major_category), '') || char(31) ||
    coalesce(NEW.email, '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.name'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.minorCategories'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.contactPerson'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.contact'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.location'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.city'), '') || char(31) ||
    coalesce(json_extract(NEW.raw, '$.deliveryLocation'), '')
  ));
END;

CREATE TRIGGER IF NOT EXISTS vendors_search_text_delete
AFTER DELETE ON vendors
BEGIN
  DELETE FROM vendor_search_text WHERE vendor_id = OLD.id;
END;

-- One row: the highest vendor rowid copied so far, and when the copy finished.
CREATE TABLE IF NOT EXISTS vendor_search_text_backfill (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_vendor_rowid INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO vendor_search_text_backfill (id, last_vendor_rowid) VALUES (1, 0);
