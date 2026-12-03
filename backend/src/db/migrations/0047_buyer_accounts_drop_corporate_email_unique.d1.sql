-- Allow multiple buyer_accounts rows to share a corporate_email (multi-account / multi-org users).
-- SQLite/D1 cannot drop an inline UNIQUE constraint via ALTER TABLE, so rebuild buyer_accounts.
CREATE TABLE IF NOT EXISTS buyer_accounts_new (
  id TEXT PRIMARY KEY,
  corporate_email TEXT,
  status TEXT,
  is_active INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  raw TEXT NOT NULL
);

INSERT OR IGNORE INTO buyer_accounts_new (id, corporate_email, status, is_active, created_at, updated_at, raw)
SELECT id, corporate_email, status, is_active, created_at, updated_at, raw FROM buyer_accounts;

DROP TABLE buyer_accounts;

ALTER TABLE buyer_accounts_new RENAME TO buyer_accounts;

CREATE INDEX IF NOT EXISTS idx_buyer_accounts_corporate_email ON buyer_accounts (corporate_email);
CREATE INDEX IF NOT EXISTS idx_buyer_accounts_corp_email_nocase ON buyer_accounts (corporate_email COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_buyer_accounts_is_active ON buyer_accounts (is_active);
CREATE INDEX IF NOT EXISTS idx_buyer_accounts_status ON buyer_accounts (status);
CREATE INDEX IF NOT EXISTS idx_buyer_accounts_created_at ON buyer_accounts (created_at DESC);
