-- 0048_buyer_accounts_corporate_email_lower_index.d1.sql
--
-- Every buyer-account email lookup filters on lower(corporate_email): the
-- session resolvers in storeService, the AI feed and notification scopes, the
-- registration checks, and the per-minute event-outbox claim that tests
-- EXISTS (... lower(b.corporate_email) = ...). The existing
-- idx_buyer_accounts_corp_email_nocase index is keyed on the bare column with
-- NOCASE collation, so SQLite cannot use it for the lower() expression and each
-- of those lookups scanned the whole table (D1 logged rows_read = 1,933 for a
-- one-row result). SQLite only uses an expression index when the query repeats
-- the indexed expression, so this index matches lower(corporate_email) exactly.
CREATE INDEX IF NOT EXISTS idx_buyer_accounts_corporate_email_lower
  ON buyer_accounts (lower(corporate_email));
