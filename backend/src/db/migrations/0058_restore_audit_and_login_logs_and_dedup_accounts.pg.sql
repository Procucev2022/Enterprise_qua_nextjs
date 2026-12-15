-- 0058_restore_audit_and_login_logs_and_dedup_accounts.pg.sql
-- 1) Restore persistent immutable audit_logs + audit_chain_state with a BEFORE DELETE trigger
-- 2) Restore persisted user_login_logs with role/portal columns
-- 3) Clean up cross-role duplicates between buyer_accounts and vendors

CREATE TABLE IF NOT EXISTS audit_logs (
  id VARCHAR(64) PRIMARY KEY,
  sequence BIGSERIAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_email VARCHAR(320),
  user_role VARCHAR(64),
  raw JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_sequence
  ON audit_logs (sequence DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
  ON audit_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_created_at
  ON audit_logs (lower(user_email), created_at DESC);

CREATE OR REPLACE FUNCTION audit_logs_prevent_delete_fn()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are immutable and cannot be deleted';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_logs_prevent_delete ON audit_logs;
CREATE TRIGGER audit_logs_prevent_delete
BEFORE DELETE ON audit_logs
FOR EACH ROW EXECUTE FUNCTION audit_logs_prevent_delete_fn();

CREATE TABLE IF NOT EXISTS audit_chain_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  head_hash VARCHAR(64) NOT NULL DEFAULT '',
  revision BIGINT NOT NULL DEFAULT 0,
  root_hash VARCHAR(64) NOT NULL DEFAULT '',
  entry_count BIGINT NOT NULL DEFAULT 0
);

INSERT INTO audit_chain_state (id, head_hash, revision, root_hash, entry_count)
VALUES (1, '', 0, '', 0)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS user_login_logs (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64),
  user_name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  phone_number VARCHAR(64),
  company_name VARCHAR(255) NOT NULL DEFAULT '',
  user_type VARCHAR(32) NOT NULL,
  role VARCHAR(64) NOT NULL DEFAULT 'buyer',
  portal VARCHAR(64) NOT NULL DEFAULT 'buyer',
  login_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  logout_at TIMESTAMPTZ,
  duration_seconds INTEGER DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
  ip_address VARCHAR(64),
  user_agent TEXT,
  device_info VARCHAR(128),
  location VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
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
  ON user_login_logs (lower(email));

DELETE FROM buyer_accounts
 WHERE EXISTS (
   SELECT 1
     FROM "user" u
     JOIN role r ON r.uuid = u.role_uuid
    WHERE lower(r.role_name) IN ('vendor', 'vendorpartner', 'partialvendor', 'registration')
      AND (
        u.uuid = buyer_accounts.id
        OR (
          lower(u.email) = lower(buyer_accounts.corporate_email)
          AND right(regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g'), 10)
            = right(regexp_replace(coalesce(buyer_accounts.raw->>'mobileNumber', ''), '[^0-9]', '', 'g'), 10)
        )
      )
 );

DELETE FROM vendors
 WHERE id IN (
   SELECT u.uuid
     FROM "user" u
     JOIN role r ON r.uuid = u.role_uuid
    WHERE lower(r.role_name) IN ('clientinitiator', 'clientinitiator1.1', 'client', 'prapprover', 'prapprover2', 'prapprover1.1', 'buyer')
 );
