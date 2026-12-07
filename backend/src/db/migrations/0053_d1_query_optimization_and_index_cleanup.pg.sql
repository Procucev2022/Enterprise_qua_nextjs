-- 0053_d1_query_optimization_and_index_cleanup.pg.sql
--
-- PostgreSQL parity migration for 0053_d1_query_optimization_and_index_cleanup.d1.sql:
-- adds targeted hot-path indexes and removes strictly redundant indexes covered by
-- existing primary keys, unique constraints, or composite indexes.

CREATE INDEX IF NOT EXISTS idx_vendors_evaluation_requested
  ON vendors (updated_at DESC)
  WHERE (raw->>'evaluationRequested')::boolean IS TRUE
     OR COALESCE(raw->>'evaluationRequestedAt', '') <> ''
     OR upper(COALESCE(status, raw->>'status', '')) = 'PENDING EVALUATION';

CREATE INDEX IF NOT EXISTS idx_vendors_added_by_buyer_company_lower
  ON vendors (lower(raw->>'addedByBuyerCompany'))
  WHERE raw->>'addedByBuyerCompany' IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_vendors_buyer_uploaded_created_at
  ON vendors (created_at DESC)
  WHERE source IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
     OR raw->>'source' IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
     OR COALESCE(raw->>'buyerId', '') <> ''
     OR COALESCE(raw->>'buyerAccountId', '') <> ''
     OR COALESCE(raw->>'buyerEmail', '') <> ''
     OR COALESCE(raw->>'addedByBuyerCompany', '') <> '';

CREATE INDEX IF NOT EXISTS idx_obd_call_campaigns_rfq_vendor_created
  ON obd_call_campaigns (rfq_number, vendor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_vendor_master_records_email_lower
  ON vendor_master_records (lower(email));

CREATE INDEX IF NOT EXISTS idx_payment_dues_comm_account_type_lower
  ON payment_dues_communications (lower(account_type));

CREATE INDEX IF NOT EXISTS idx_vdir_sessions_email_lower_login
  ON vendor_directory_sessions (lower(email), login_at DESC);
CREATE INDEX IF NOT EXISTS idx_vdir_sessions_login_at
  ON vendor_directory_sessions (login_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_id_created
  ON notifications (recipient_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chaser_queue_vendor_created
  ON chaser_queue (vendor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_event_outbox_status_lease
  ON event_outbox (status, lease_until)
  WHERE status = 'processing';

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
