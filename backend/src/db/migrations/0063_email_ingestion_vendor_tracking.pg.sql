-- 0063_email_ingestion_vendor_tracking.pg.sql
--
-- Records attributed vendor_id and actual_vendor_email directly on
-- email_ingestion_log so CC-attributed, explicit company-name, and CM Regards
-- submissions can be tracked without parsing JSON blobs.

ALTER TABLE email_ingestion_log ADD COLUMN IF NOT EXISTS vendor_id TEXT;
ALTER TABLE email_ingestion_log ADD COLUMN IF NOT EXISTS actual_vendor_email TEXT;

CREATE INDEX IF NOT EXISTS idx_email_ingestion_log_vendor_rfq
  ON email_ingestion_log (vendor_id, rfq_id);
