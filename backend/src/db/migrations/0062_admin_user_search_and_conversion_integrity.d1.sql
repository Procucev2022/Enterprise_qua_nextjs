-- 0062_admin_user_search_and_conversion_integrity.d1.sql
--
-- 1) Persist normalized digits-only and trailing-10-digit phone columns on "user"
--    with supporting B-tree indexes so phone searches (+91, +98..., 10-digit, 7+ prefix)
--    resolve via index scans on Cloudflare D1 without full table scans.
-- 2) Add case-insensitive lookup indexes on "user"(email), "user"(username), and
--    organization(organization_name).
-- 3) Create a compact, trigger-maintained user_search_text table (mirrored after
--    0055_vendor_search_text) so middle-word, @domain, and legacy non-email account
--    searches run in milliseconds without fragile FTS5 virtual tables.

ALTER TABLE "user" ADD COLUMN phone_digits TEXT;
ALTER TABLE "user" ADD COLUMN phone_last10 TEXT;

CREATE INDEX IF NOT EXISTS idx_user_phone_digits ON "user" (phone_digits);
CREATE INDEX IF NOT EXISTS idx_user_phone_last10 ON "user" (phone_last10);
CREATE INDEX IF NOT EXISTS idx_user_email_nocase ON "user" (email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_user_username_nocase ON "user" (username COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_org_name_nocase ON organization (organization_name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS user_search_text (
  created_ts TEXT NOT NULL,
  user_uuid TEXT NOT NULL,
  search_text TEXT NOT NULL,
  PRIMARY KEY (created_ts, user_uuid)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_user_search_text_user ON user_search_text (user_uuid);

CREATE TRIGGER IF NOT EXISTS users_search_text_insert
AFTER INSERT ON "user"
WHEN NEW.uuid IS NOT NULL
BEGIN
  DELETE FROM user_search_text WHERE user_uuid = NEW.uuid;
  INSERT INTO user_search_text (created_ts, user_uuid, search_text)
  VALUES (
    coalesce(NEW.created_ts, ''),
    NEW.uuid,
    lower(
      coalesce(NEW.email, '') || char(31) ||
      coalesce(NEW.username, '') || char(31) ||
      coalesce(NEW.full_name, '') || char(31) ||
      coalesce(NEW.first_name, '') || char(31) ||
      coalesce(NEW.organization_name, '') || char(31) ||
      coalesce(NEW.phone, '') || char(31) ||
      coalesce(NEW.phone_digits, '') || char(31) ||
      coalesce(NEW.phone_last10, '') || char(31) ||
      coalesce((SELECT o.organization_name FROM organization o WHERE o.uuid = NEW.org_uuid LIMIT 1), '') || char(31) ||
      coalesce((SELECT o.city FROM organization o WHERE o.uuid = NEW.org_uuid LIMIT 1), '')
    )
  );
END;

CREATE TRIGGER IF NOT EXISTS users_search_text_update
AFTER UPDATE OF uuid, email, username, full_name, first_name, organization_name, phone, phone_digits, phone_last10, org_uuid, created_ts ON "user"
WHEN NEW.uuid IS NOT NULL AND (
  NEW.uuid IS NOT OLD.uuid
  OR NEW.created_ts IS NOT OLD.created_ts
  OR coalesce(NEW.email, '') IS NOT coalesce(OLD.email, '')
  OR coalesce(NEW.username, '') IS NOT coalesce(OLD.username, '')
  OR coalesce(NEW.full_name, '') IS NOT coalesce(OLD.full_name, '')
  OR coalesce(NEW.first_name, '') IS NOT coalesce(OLD.first_name, '')
  OR coalesce(NEW.organization_name, '') IS NOT coalesce(OLD.organization_name, '')
  OR coalesce(NEW.phone, '') IS NOT coalesce(OLD.phone, '')
  OR coalesce(NEW.phone_digits, '') IS NOT coalesce(OLD.phone_digits, '')
  OR coalesce(NEW.phone_last10, '') IS NOT coalesce(OLD.phone_last10, '')
  OR coalesce(NEW.org_uuid, '') IS NOT coalesce(OLD.org_uuid, '')
)
BEGIN
  DELETE FROM user_search_text WHERE user_uuid IN (OLD.uuid, NEW.uuid);
  INSERT INTO user_search_text (created_ts, user_uuid, search_text)
  VALUES (
    coalesce(NEW.created_ts, ''),
    NEW.uuid,
    lower(
      coalesce(NEW.email, '') || char(31) ||
      coalesce(NEW.username, '') || char(31) ||
      coalesce(NEW.full_name, '') || char(31) ||
      coalesce(NEW.first_name, '') || char(31) ||
      coalesce(NEW.organization_name, '') || char(31) ||
      coalesce(NEW.phone, '') || char(31) ||
      coalesce(NEW.phone_digits, '') || char(31) ||
      coalesce(NEW.phone_last10, '') || char(31) ||
      coalesce((SELECT o.organization_name FROM organization o WHERE o.uuid = NEW.org_uuid LIMIT 1), '') || char(31) ||
      coalesce((SELECT o.city FROM organization o WHERE o.uuid = NEW.org_uuid LIMIT 1), '')
    )
  );
END;

CREATE TRIGGER IF NOT EXISTS users_search_text_delete
AFTER DELETE ON "user"
BEGIN
  DELETE FROM user_search_text WHERE user_uuid = OLD.uuid;
END;

CREATE TABLE IF NOT EXISTS user_search_text_backfill (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_user_rowid INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO user_search_text_backfill (id, last_user_rowid) VALUES (1, 0);
