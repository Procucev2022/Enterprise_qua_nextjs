-- 0053_d1_query_optimization_and_index_cleanup.d1.sql
--
-- Targeted access paths eliminating verified full-table scans on Cloudflare D1
-- (validated via EXPLAIN QUERY PLAN in node:sqlite without ANALYZE statistics),
-- plus removal of 15 strictly redundant indexes whose leading columns and
-- collations are already covered by a PRIMARY KEY, UNIQUE constraint, or longer
-- composite index on the same table (saving +1 D1 row written per dropped index
-- on every mutation).
--
-- 1. Partial index for 360-degree evaluation-requested vendors (evaluation360Queries.js).
--    Replaces a full 630k-row SCAN vendors on GET /api/evaluations/requests.
CREATE INDEX IF NOT EXISTS idx_vendors_evaluation_requested
  ON vendors (updated_at DESC)
  WHERE json_extract(raw, '$.evaluationRequested') IN (1, 'true', 'TRUE')
     OR COALESCE(json_extract(raw, '$.evaluationRequestedAt'), '') <> ''
     OR upper(COALESCE(status, json_extract(raw, '$.status'), '')) = 'PENDING EVALUATION';

-- 2. Partial expression index for addedByBuyerCompany so getVendorsUploadedByBuyerFromDB
--    uses MULTI-INDEX OR across all four buyer-ownership columns instead of scanning vendors.
CREATE INDEX IF NOT EXISTS idx_vendors_added_by_buyer_company_lower
  ON vendors (lower(json_extract(raw, '$.addedByBuyerCompany')))
  WHERE json_extract(raw, '$.addedByBuyerCompany') IS NOT NULL;

-- 3. Partial index for buyerUploadedOnly vendor directory pages & counts.
--    Holds only buyer-owned/uploaded rows instead of walking ~630k public vendors.
CREATE INDEX IF NOT EXISTS idx_vendors_buyer_uploaded_created_at
  ON vendors (created_at DESC)
  WHERE source IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
     OR json_extract(raw, '$.source') IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
     OR COALESCE(json_extract(raw, '$.buyerId'), '') <> ''
     OR COALESCE(json_extract(raw, '$.buyerAccountId'), '') <> ''
     OR COALESCE(json_extract(raw, '$.buyerEmail'), '') <> ''
     OR COALESCE(json_extract(raw, '$.addedByBuyerCompany'), '') <> '';

-- 4. Composite lookup index for obdCallQueries.getLatestCallCampaignForVendor.
CREATE INDEX IF NOT EXISTS idx_obd_call_campaigns_rfq_vendor_created
  ON obd_call_campaigns (rfq_number, vendor_id, created_at DESC);

-- 5. Case-insensitive email lookup on vendor_master_records (getAssociatedBuyersForVendorFromDB).
CREATE INDEX IF NOT EXISTS idx_vendor_master_records_email_lower
  ON vendor_master_records (lower(email));

-- 6. Case-insensitive account_type lookup on payment_dues_communications (outreach analytics).
CREATE INDEX IF NOT EXISTS idx_payment_dues_comm_account_type_lower
  ON payment_dues_communications (lower(account_type));

-- 7. Vendor directory session history & login log ordering indexes.
CREATE INDEX IF NOT EXISTS idx_vdir_sessions_email_lower_login
  ON vendor_directory_sessions (lower(email), login_at DESC);
CREATE INDEX IF NOT EXISTS idx_vdir_sessions_login_at
  ON vendor_directory_sessions (login_at DESC);

-- 8. Recipient-ID + created_at index on notifications (getNotificationsFromDB & communication history).
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_id_created
  ON notifications (recipient_id, created_at DESC);

-- 9. Vendor-ID + created_at index on chaser_queue (vendor dossier communication history).
CREATE INDEX IF NOT EXISTS idx_chaser_queue_vendor_created
  ON chaser_queue (vendor_id, created_at DESC);

-- 10. Partial lease-expiry index on event_outbox for the per-minute stale-claim branch.
CREATE INDEX IF NOT EXISTS idx_event_outbox_status_lease
  ON event_outbox (status, lease_until)
  WHERE status = 'processing';

-- 11. Drop 15 strictly redundant indexes covered by a PK, UNIQUE constraint, or longer index:
--   idx_email_ingestion_log_message_id     -> PRIMARY KEY (message_id)
--   idx_email_ingestion_log_status         -> idx_email_ingestion_log_status_processed (status, processed_at ASC)
--   idx_org_division_category_org_active   -> idx_org_division_category_org_active_order
--   idx_org_division_category_user_active  -> idx_org_division_category_user_active_order
--   idx_user_role_uuid                     -> idx_user_role_created (role_uuid, created_ts DESC, uuid DESC)
--   idx_user_preferences_user              -> PRIMARY KEY (user_key, pref_key)
--   idx_rfq_unlocks_vendor                 -> UNIQUE (vendor_id, rfq_id)
--   idx_vci_vendor_id                      -> PRIMARY KEY (vendor_id, category_name COLLATE NOCASE, category_type)
--   idx_vendor_dispatch_templates_org      -> UNIQUE (organization_id, template_type)
--   idx_vendor_master_records_session      -> UNIQUE (session_id, vendor_code)
--   idx_vendor_master_records_org          -> idx_vendor_master_records_code (organization_id, vendor_code)
--   idx_po_line_items_session              -> idx_po_line_items_horizon (session_id, in_horizon)
--   idx_po_line_items_org                  -> idx_po_line_items_vendor_code (organization_id, vendor_code)
--   idx_vendor_category_mappings_session   -> UNIQUE (session_id, vendor_record_id)
--   idx_vendor_category_mappings_org       -> idx_vendor_category_mappings_major (organization_id, buyer_major_category)
DROP INDEX IF EXISTS idx_email_ingestion_log_message_id;
DROP INDEX IF EXISTS idx_email_ingestion_log_status;
DROP INDEX IF EXISTS idx_org_division_category_org_active;
DROP INDEX IF EXISTS idx_org_division_category_user_active;
DROP INDEX IF EXISTS idx_user_role_uuid;
DROP INDEX IF EXISTS idx_user_preferences_user;
DROP INDEX IF EXISTS idx_rfq_unlocks_vendor;
DROP INDEX IF EXISTS idx_vci_vendor_id;
DROP INDEX IF EXISTS idx_vendor_dispatch_templates_org;
DROP INDEX IF EXISTS idx_vendor_master_records_session;
DROP INDEX IF EXISTS idx_vendor_master_records_org;
DROP INDEX IF EXISTS idx_po_line_items_session;
DROP INDEX IF EXISTS idx_po_line_items_org;
DROP INDEX IF EXISTS idx_vendor_category_mappings_session;
DROP INDEX IF EXISTS idx_vendor_category_mappings_org;
