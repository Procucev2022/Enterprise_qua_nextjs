CREATE INDEX IF NOT EXISTS idx_user_created_ts
  ON "user" (created_ts DESC, uuid ASC);

CREATE INDEX IF NOT EXISTS idx_user_full_name_nocase
  ON "user" (full_name COLLATE NOCASE);
