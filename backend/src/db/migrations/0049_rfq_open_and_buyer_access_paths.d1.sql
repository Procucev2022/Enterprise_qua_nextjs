-- 0049_rfq_open_and_buyer_access_paths.d1.sql
--
-- Index-driven access paths for the RFQ reads that scanned the whole rfqs table.
--
-- 1. The per-minute cron statements. closeExpiredRFQsInDB and
--    listDueV0RfqsForQuotesDispatchFromDB filter on JSON fields, so each run read
--    every RFQ (logged: up to 576 and 446 rows per run, 1,440 runs a day each).
--    Each partial index below holds only the rows its cron statement can still act
--    on (open RFQs; open V0 RFQs whose buyer comparison has not been sent), so a run
--    reads those rows instead of the table. A partial index is used only when the
--    query repeats its WHERE terms exactly: keep these predicates term-for-term
--    identical to the two statements in domainQueries.js. SQLite maintains the
--    entries on every write, so there is no backfill and nothing can drift.
--
-- 2. The buyer-scoped RFQ list (getRFQsFromDB with a buyer account). It matches an
--    RFQ by raw.buyerAccountId, raw.buyerId or an entry of raw.sharedBuyerAccountIds.
--    With an index per branch SQLite answers it as a multi-index OR lookup instead of
--    a scan. The shared-buyer index only holds RFQs that carry that field.
CREATE INDEX IF NOT EXISTS idx_rfqs_open_for_close
  ON rfqs (created_at)
  WHERE COALESCE(json_extract(raw, '$.status'), status, '') NOT IN ('Closed', 'PO Generated', 'Expired');
CREATE INDEX IF NOT EXISTS idx_rfqs_v0_quotes_dispatch_pending
  ON rfqs (created_at)
  WHERE buyer_quotes_sent_at IS NULL
    AND lower(COALESCE(sourcing_mode, json_extract(raw, '$.sourcingMode'), '')) IN ('mode_0', 'v0', 'version_0')
    AND COALESCE(status, json_extract(raw, '$.status'), '') NOT IN ('Closed', 'Expired', 'PO Generated');
CREATE INDEX IF NOT EXISTS idx_rfqs_raw_buyer_account_id
  ON rfqs (json_extract(raw, '$.buyerAccountId'));
CREATE INDEX IF NOT EXISTS idx_rfqs_raw_buyer_id
  ON rfqs (json_extract(raw, '$.buyerId'));
CREATE INDEX IF NOT EXISTS idx_rfqs_raw_shared_buyers
  ON rfqs (json_extract(raw, '$.sharedBuyerAccountIds'))
  WHERE json_extract(raw, '$.sharedBuyerAccountIds') IS NOT NULL;
