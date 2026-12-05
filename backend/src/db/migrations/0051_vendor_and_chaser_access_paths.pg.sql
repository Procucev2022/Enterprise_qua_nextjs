-- 0051_vendor_and_chaser_access_paths.pg.sql
--
-- PostgreSQL counterpart of 0051_vendor_and_chaser_access_paths.d1.sql. The partial index repeats
-- the PostgreSQL text of getAssociatedBuyersForVendorFromDB's buyer-linked filter term for term.
-- idx_vendors_major_category_nocase exists only on D1. The other covered indexes are dropped here
-- too: the UNIQUE constraints already index vendors.email and rfqs.rfq_number, and
-- idx_vendors_source_created and idx_rfqs_status_created cover the single-column status and source
-- indexes.
CREATE INDEX IF NOT EXISTS idx_vendors_buyer_linked_phone
  ON vendors ((raw->>'phone'))
  WHERE raw->>'buyerId' IS NOT NULL
     OR raw->>'buyerAccountId' IS NOT NULL
     OR raw->>'buyerEmail' IS NOT NULL
     OR raw->>'addedByBuyerCompany' IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chaser_queue_channel_created_at
  ON chaser_queue (channel, created_at);
DROP INDEX IF EXISTS idx_vendors_email;
DROP INDEX IF EXISTS idx_rfqs_rfq_number;
DROP INDEX IF EXISTS idx_vendors_source;
DROP INDEX IF EXISTS idx_rfqs_status;
