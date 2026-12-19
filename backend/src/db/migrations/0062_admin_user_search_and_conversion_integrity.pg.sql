-- 0062_admin_user_search_and_conversion_integrity.pg.sql
--
-- PostgreSQL counterpart of 0062_admin_user_search_and_conversion_integrity.d1.sql.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS phone_digits VARCHAR(32);
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS phone_last10 VARCHAR(16);

CREATE INDEX IF NOT EXISTS idx_user_phone_digits ON "user" (phone_digits);
CREATE INDEX IF NOT EXISTS idx_user_phone_last10 ON "user" (phone_last10);
CREATE INDEX IF NOT EXISTS idx_user_email_nocase ON "user" (lower(email));
CREATE INDEX IF NOT EXISTS idx_user_username_nocase ON "user" (lower(username));
CREATE INDEX IF NOT EXISTS idx_org_name_nocase ON organization (lower(organization_name));

CREATE TABLE IF NOT EXISTS user_search_text (
  created_ts TEXT NOT NULL,
  user_uuid VARCHAR(64) NOT NULL,
  search_text TEXT NOT NULL,
  PRIMARY KEY (created_ts, user_uuid)
);

CREATE INDEX IF NOT EXISTS idx_user_search_text_user ON user_search_text (user_uuid);

CREATE TABLE IF NOT EXISTS user_search_text_backfill (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  last_user_rowid BIGINT NOT NULL DEFAULT 0,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO user_search_text_backfill (id, last_user_rowid) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;
