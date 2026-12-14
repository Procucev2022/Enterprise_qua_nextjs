-- 0058_restore_audit_and_login_logs_and_dedup_accounts.d1.sql
-- 1) Restore persistent immutable audit_logs + audit_chain_state with a SQLite BEFORE DELETE trigger
-- 2) Restore persisted user_login_logs with role/portal columns so D1 isolates share CM & Admin login history
-- 3) Clean up cross-role duplicates where a vendor user still has a matching buyer_accounts row or vice versa

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  sequence INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  user_email TEXT,
  user_role TEXT,
  raw TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_sequence
  ON audit_logs (sequence DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
  ON audit_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_created_at
  ON audit_logs (user_email COLLATE NOCASE, created_at DESC);

CREATE TRIGGER IF NOT EXISTS audit_logs_prevent_delete
BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'Audit logs are immutable and cannot be deleted');
END;

CREATE TABLE IF NOT EXISTS audit_chain_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  head_hash TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0,
  root_hash TEXT NOT NULL DEFAULT '',
  entry_count INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO audit_chain_state (id, head_hash, revision, root_hash, entry_count)
VALUES (1, '', 0, '', 0);

CREATE TABLE IF NOT EXISTS user_login_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  user_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone_number TEXT,
  company_name TEXT NOT NULL DEFAULT '',
  user_type TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'buyer',
  portal TEXT NOT NULL DEFAULT 'buyer',
  login_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  logout_at TEXT,
  duration_seconds INTEGER DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  ip_address TEXT,
  user_agent TEXT,
  device_info TEXT,
  location TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_user_login_logs_user_type
  ON user_login_logs (user_type);

CREATE INDEX IF NOT EXISTS idx_user_login_logs_role_login_at
  ON user_login_logs (role, login_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_login_logs_login_at
  ON user_login_logs (login_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_login_logs_status
  ON user_login_logs (status);

CREATE INDEX IF NOT EXISTS idx_user_login_logs_email
  ON user_login_logs (email COLLATE NOCASE);

-- Remove stale buyer_accounts rows whose authoritative "user" UUID is now a Vendor (PK lookup).
DELETE FROM buyer_accounts
 WHERE id IN (
   SELECT u.uuid
     FROM "user" u
     JOIN role r ON r.uuid = u.role_uuid
    WHERE lower(r.role_name) IN ('vendor', 'vendorpartner', 'partialvendor', 'registration')
 );

-- Remove stale buyer_accounts rows matching a Vendor "user" by corporate email when user.phone is blank.
DELETE FROM buyer_accounts
 WHERE lower(corporate_email) IN (
   SELECT lower(u.email)
     FROM "user" u
     JOIN role r ON r.uuid = u.role_uuid
    WHERE lower(r.role_name) IN ('vendor', 'vendorpartner', 'partialvendor', 'registration')
      AND coalesce(trim(u.phone), '') = ''
      AND coalesce(trim(u.email), '') != ''
 );

-- Remove stale buyer_accounts rows matching a Vendor "user" by corporate email + 10-digit phone
-- without self-referencing buyer_accounts in the subquery.
-- Leading `lower(corporate_email) IN (...)` lets SQLite probe `idx_buyer_accounts_email_lower` first.
DELETE FROM buyer_accounts
 WHERE lower(corporate_email) IN (
   SELECT lower(u.email)
     FROM "user" u
     JOIN role r ON r.uuid = u.role_uuid
    WHERE lower(r.role_name) IN ('vendor', 'vendorpartner', 'partialvendor', 'registration')
      AND coalesce(trim(u.email), '') != ''
      AND length(replace(replace(coalesce(u.phone, ''), '+', ''), ' ', '')) >= 10
 )
   AND (
     lower(corporate_email) || '|' ||
     substr(replace(replace(coalesce(json_extract(raw, '$.mobileNumber'), ''), '+', ''), ' ', ''), -10)
   ) IN (
     SELECT lower(u.email) || '|' ||
            substr(replace(replace(coalesce(u.phone, ''), '+', ''), ' ', ''), -10)
       FROM "user" u
       JOIN role r ON r.uuid = u.role_uuid
      WHERE lower(r.role_name) IN ('vendor', 'vendorpartner', 'partialvendor', 'registration')
        AND coalesce(trim(u.email), '') != ''
        AND length(replace(replace(coalesce(u.phone, ''), '+', ''), ' ', '')) >= 10
   );

-- Remove stale vendors rows whose authoritative "user" account is now a Buyer (index probe on vendors PK).
DELETE FROM vendors
 WHERE id IN (
   SELECT u.uuid
     FROM "user" u
     JOIN role r ON r.uuid = u.role_uuid
    WHERE lower(r.role_name) IN ('clientinitiator', 'clientinitiator1.1', 'client', 'prapprover', 'prapprover2', 'prapprover1.1', 'buyer')
 );
