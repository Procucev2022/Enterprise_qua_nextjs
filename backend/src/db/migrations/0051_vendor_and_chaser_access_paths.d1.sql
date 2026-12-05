-- 0051_vendor_and_chaser_access_paths.d1.sql
--
-- Access paths for statements that `wrangler d1 insights` showed scanning whole tables on the
-- prod clone, and the removal of three indexes that a longer index already covers.
--
-- 1. The vendor dossier's buyer lookup (getAssociatedBuyersForVendorFromDB) matched buyer-linked
--    vendors by email or raw.phone and read all ~634k vendors per view (1.9 s each). Its email
--    branch now uses idx_vendors_email_nocase and its phone branch this partial index, which holds
--    only vendors a buyer added. A partial index is used only when the query repeats its WHERE
--    terms: keep them identical to BUYER_LINKED_VENDOR_SQL_D1 in domainQueries.js.
-- 2. The call log reads chaser_queue by channel and created_at and scanned the table
--    (~14k rows per run).
-- 3. Each dropped index is covered by another index on the same table with the same leading
--    columns and collation, so every query it served can use that one:
--      idx_vendors_email                 -> the UNIQUE constraint's index on vendors.email
--      idx_rfqs_rfq_number               -> the UNIQUE constraint's index on rfqs.rfq_number
--      idx_vendors_source                -> idx_vendors_source_created (source, created_at DESC)
--      idx_vendors_major_category_nocase -> idx_vendors_major_category_created_at
--                                           (major_category COLLATE NOCASE, created_at DESC)
--      idx_rfqs_status                   -> idx_rfqs_status_created (status, created_at DESC)
--    Each one cost an extra written row on every vendor or RFQ write, plus its storage.
CREATE INDEX IF NOT EXISTS idx_vendors_buyer_linked_phone
  ON vendors (json_extract(raw, '$.phone'))
  WHERE json_extract(raw, '$.buyerId') IS NOT NULL
     OR json_extract(raw, '$.buyerAccountId') IS NOT NULL
     OR json_extract(raw, '$.buyerEmail') IS NOT NULL
     OR json_extract(raw, '$.addedByBuyerCompany') IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chaser_queue_channel_created_at
  ON chaser_queue (channel, created_at);
DROP INDEX IF EXISTS idx_vendors_email;
DROP INDEX IF EXISTS idx_rfqs_rfq_number;
DROP INDEX IF EXISTS idx_vendors_source;
DROP INDEX IF EXISTS idx_vendors_major_category_nocase;
DROP INDEX IF EXISTS idx_rfqs_status;
