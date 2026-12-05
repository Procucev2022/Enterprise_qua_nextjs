-- 0048_buyer_accounts_corporate_email_lower_index.pg.sql
--
-- PostgreSQL counterpart of 0048_buyer_accounts_corporate_email_lower_index.d1.sql.
-- Buyer-account email lookups filter on lower(corporate_email), which the plain
-- corporate_email index cannot serve.
CREATE INDEX IF NOT EXISTS idx_buyer_accounts_corporate_email_lower
  ON buyer_accounts (lower(corporate_email));
