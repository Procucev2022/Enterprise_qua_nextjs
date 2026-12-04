-- 0049_rfq_open_and_buyer_access_paths.pg.sql
--
-- PostgreSQL counterpart of 0049_rfq_open_and_buyer_access_paths.d1.sql.
-- The partial-index predicates repeat the PostgreSQL text of closeExpiredRFQsInDB
-- and listDueV0RfqsForQuotesDispatchFromDB term for term.
CREATE INDEX IF NOT EXISTS idx_rfqs_open_for_close
  ON rfqs (created_at)
  WHERE COALESCE(raw->>'status', status, '') NOT IN ('Closed', 'PO Generated', 'Expired');
CREATE INDEX IF NOT EXISTS idx_rfqs_v0_quotes_dispatch_pending
  ON rfqs (created_at)
  WHERE buyer_quotes_sent_at IS NULL
    AND lower(COALESCE(sourcing_mode, raw->>'sourcingMode', '')) IN ('mode_0', 'v0', 'version_0')
    AND COALESCE(status, raw->>'status', '') NOT IN ('Closed', 'Expired', 'PO Generated');
CREATE INDEX IF NOT EXISTS idx_rfqs_raw_buyer_account_id
  ON rfqs ((raw->>'buyerAccountId'));
CREATE INDEX IF NOT EXISTS idx_rfqs_raw_buyer_id
  ON rfqs ((raw->>'buyerId'));
CREATE INDEX IF NOT EXISTS idx_rfqs_raw_shared_buyers
  ON rfqs USING GIN ((raw->'sharedBuyerAccountIds'));
